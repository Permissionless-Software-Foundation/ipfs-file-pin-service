/*
  Pool registry adapter (PS010 infra-changes deliverable #4).

  The pin-service is statically configured in Phase 1. This adapter adds the
  opt-in registry tier: it mirrors PSP1 announcements from an interim
  controller address into Mongo, keeps their chain links, and resolves the
  epoch that was active at a claim's block height.

  This module never signs or broadcasts a transaction. It only reads the wallet
  address history the service already uses (`getTransactions` / `getTxData` on
  minimal-slp-wallet), the wallet's block-header API, and writes Mongo
  documents.

  Auth is the interim bootstrap tier from PS010 §4.2: the first input's prevout
  address must canonicalize to POOL_REGISTRY_CONTROLLER. The long-term council
  (PS009 v2) check is deliberately not implemented here; it has a single marked
  hook below so it can replace the interim check without moving the chain code.
*/

// Shared PS010 registry codec. Decode is imported, never reimplemented.
// Imported from the package entry point: psffpp-payments exports only '.',
// './package.json', './artifacts/*' and './contracts/*'.
import {
  decodeAnnouncement,
  isPsP1,
  ZERO_TXID
} from 'psffpp-payments'

// Local libraries
import config from '../../config/index.js'
import PoolRegistryModel from './localdb/models/pool-registry.js'
import { decodeMainnetAddress } from '../use-cases/bch-payment.js'

const TX_BATCH_SIZE = 20

function isSafeNonNegativeInteger (value) {
  return Number.isSafeInteger(value) && value >= 0
}

function isSafePositiveInteger (value) {
  return Number.isSafeInteger(value) && value > 0
}

// Normalize the shapes minimal-slp-wallet / bch-js return for address history.
// An unrecognised shape is an error, not an empty history: treating it as empty
// would mark the sync fresh and silently keep stale epochs authoritative.
function historyEntries (data) {
  let list
  if (Array.isArray(data)) {
    list = data
  } else if (data && Array.isArray(data.transactions)) {
    list = data.transactions
  } else {
    throw new Error('PoolRegistry: unrecognised address-history response shape.')
  }

  return list
    .map(entry => ({
      txid: String(entry.txid || entry.tx_hash || entry.hash || '').toLowerCase(),
      height: Number(entry.height)
    }))
    .filter(entry => /^[0-9a-f]{64}$/.test(entry.txid) && Number.isFinite(entry.height))
}

function txDataList (data) {
  if (Array.isArray(data)) return data
  if (data && Array.isArray(data.txData)) return data.txData
  return []
}

function txScriptHex (txDetails) {
  const out = txDetails && Array.isArray(txDetails.vout) ? txDetails.vout[0] : null
  if (!out) return null

  if (out.scriptPubKey && typeof out.scriptPubKey.hex === 'string') return out.scriptPubKey.hex
  if (typeof out.scriptPubKey === 'string') return out.scriptPubKey
  if (typeof out.script === 'string') return out.script
  return null
}

// The first input's prevout. Auth never reads the API-reported input address:
// that is a display string the API controls, not proof of what the input spends.
function firstInputOutpoint (txDetails) {
  const vin = txDetails && Array.isArray(txDetails.vin) ? txDetails.vin[0] : null
  if (!vin || typeof vin !== 'object') return null

  const txid = vin.txid || vin.tx_hash
  const vout = Number(vin.vout)
  if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/i.test(txid)) return null
  if (!isSafeNonNegativeInteger(vout)) return null

  return { txid: txid.toLowerCase(), vout }
}

function scriptHexFromOutput (vout) {
  if (!vout || typeof vout !== 'object') return null
  if (vout.scriptPubKey && typeof vout.scriptPubKey.hex === 'string') return vout.scriptPubKey.hex
  if (typeof vout.scriptPubKey === 'string') return vout.scriptPubKey
  if (typeof vout.script === 'string') return vout.script
  return null
}

function epochFromDoc (doc) {
  if (!doc) return null

  return {
    poolAddress: doc.poolAddress,
    satsPerMb: doc.satsPerMb,
    validFromHeight: doc.validFromHeight,
    registryTxid: doc.registryTxid,
    prevRegistryTxid: doc.prevRegistryTxid,
    controllerAddress: doc.controllerAddress,
    height: doc.height,
    // Derived from the txid for documents written before isSeed existed.
    isSeed: doc.isSeed === true || doc.registryTxid === 'seed'
  }
}

class PoolRegistry {
  constructor (localConfig = {}) {
    this.config = localConfig.config || config
    this.Model = localConfig.Model || PoolRegistryModel
    // The wallet is attached by the adapters bootstrap, once minimal-slp-wallet
    // exists. Tests inject a plain mock wallet instead.
    this.wallet = localConfig.wallet || null

    this.enabled = !!this.config.poolRegistryController
    this.syncMs = isSafePositiveInteger(this.config.poolRegistrySyncMs)
      ? this.config.poolRegistrySyncMs
      : 300000
    this.maxStalenessMs = isSafePositiveInteger(this.config.poolRegistryMaxStalenessMs)
      ? this.config.poolRegistryMaxStalenessMs
      : this.syncMs * 3
    this.historyFrom = isSafeNonNegativeInteger(this.config.poolRegistryHistoryFrom)
      ? this.config.poolRegistryHistoryFrom
      : 0

    // Successful-sync metadata. lastSyncAt is only advanced on success, so it is
    // safe to use as the freshness clock. A failed sync leaves the previous
    // good value in place and records the error for /ipfs/pool-registry.
    this.lastSyncAt = 0
    this.lastSyncOk = false
    this.lastError = null
    this.syncPromise = null
    this.timer = null
    this.normalizedController = null
    this.controllerScriptHex = null

    // Immutable blockhash -> height lookups are memoised. The chain tip is
    // cached for one refresh interval because it does move.
    this._blockHeightCache = new Map()
    this._tipHeight = null
    this._tipAt = 0

    if (this.enabled) {
      // Config already validates this at startup. Keep the guard here too so a
      // programmatic config cannot silently enable an unusable controller.
      //
      // The controller is mainnet-gated: decodeMainnetAddress() throws for any
      // non-bitcoincash: prefix. This matters for auth, not just for display: a
      // bchtest:/bchreg: address with the same 20-byte hash derives the identical
      // P2PKH locking script, so a testnet-encoded controller would satisfy the
      // first-vin proof below. The script compared by _isAuthorised() is derived
      // from this gated decode and nothing else.
      let controller
      try {
        controller = decodeMainnetAddress(this.config.poolRegistryController)
      } catch (err) {
        throw new Error(`POOL_REGISTRY_CONTROLLER must be a mainnet-only (bitcoincash:) P2PKH address: ${err.message}. Refusing to enable the pool registry.`)
      }
      if (controller.type !== 0 || controller.hash.length !== 40) {
        throw new Error(`POOL_REGISTRY_CONTROLLER must be a mainnet-only (bitcoincash:) P2PKH address with a 20-byte hash; got ${controller.addressType} (${controller.prefix}:).`)
      }
      this.normalizedController = controller.lockingPayload
      this.controllerScriptHex = `76a914${controller.hash}88ac`

      // The optional bootstrap seed is a pool address, so it is mainnet-only too:
      // a seed announced for another network must never be stored, because a
      // stored epoch can validate claims.
      const seedAddress = this.config.poolRegistrySeed && this.config.poolRegistrySeed.address
      if (seedAddress) {
        try {
          decodeMainnetAddress(seedAddress)
        } catch (err) {
          throw new Error(`POOL_REGISTRY_SEED_ADDRESS must be a mainnet pool address: ${err.message}.`)
        }
      }
    }

    // Bind subfunctions
    this.syncFromAuthority = this.syncFromAuthority.bind(this)
    this.ensureFresh = this.ensureFresh.bind(this)
    this.getEpochAtHeight = this.getEpochAtHeight.bind(this)
    this.getCurrentEpoch = this.getCurrentEpoch.bind(this)
    this._onChainEpochAtOrBelow = this._onChainEpochAtOrBelow.bind(this)
    this.getBlockHeight = this.getBlockHeight.bind(this)
    this.getChainTipHeight = this.getChainTipHeight.bind(this)
    this.getFreshness = this.getFreshness.bind(this)
    this.getStatus = this.getStatus.bind(this)
    this.list = this.list.bind(this)
    this.start = this.start.bind(this)
    this.stop = this.stop.bind(this)
    this._syncUnlocked = this._syncUnlocked.bind(this)
    this._fetchAuthorityHistory = this._fetchAuthorityHistory.bind(this)
    this._fetchTxData = this._fetchTxData.bind(this)
    this._loadEpochs = this._loadEpochs.bind(this)
    this._ensureSeed = this._ensureSeed.bind(this)
    this._validateRecord = this._validateRecord.bind(this)
    this._isAuthorised = this._isAuthorised.bind(this)
    this._walletStack = this._walletStack.bind(this)
  }

  // The wallet stack used by the rest of the service. Prefer a minimal-slp-wallet
  // instance; accept the Wallet adapter that wraps it.
  _walletStack () {
    const wallet = (this.wallet && this.wallet.bchWallet) || this.wallet
    if (!wallet || typeof wallet.getTxData !== 'function') {
      throw new Error('PoolRegistry requires the service wallet (minimal-slp-wallet) to be attached.')
    }
    return wallet
  }

  _blockchainApi () {
    const wallet = this._walletStack()
    const bchjs = wallet.bchjs || (wallet.bchWallet && wallet.bchWallet.bchjs)
    const blockchain = bchjs && bchjs.Blockchain

    if (!blockchain || typeof blockchain.getBlockHeader !== 'function') {
      throw new Error('PoolRegistry wallet does not expose bchjs.Blockchain.getBlockHeader().')
    }

    return blockchain
  }

  // Resolve a blockhash to its height through the wallet's block-header API.
  // Block heights are immutable, so a successful lookup is cached forever.
  async getBlockHeight (blockhash) {
    if (typeof blockhash !== 'string' || !/^[0-9a-f]{64}$/i.test(blockhash)) {
      throw new Error(`PoolRegistry: invalid blockhash: ${String(blockhash)}`)
    }

    const key = blockhash.toLowerCase()
    if (this._blockHeightCache.has(key)) return this._blockHeightCache.get(key)

    const blockchain = this._blockchainApi()
    const response = await blockchain.getBlockHeader(blockhash)
    const header = Array.isArray(response) ? response[0] : response
    const height = Number(header && (header.height ?? header.blockheight))

    if (!isSafeNonNegativeInteger(height) || height <= 0) {
      throw new Error(`PoolRegistry: block header for ${blockhash} has no usable height.`)
    }

    this._blockHeightCache.set(key, height)
    return height
  }

  // Current chain tip height, used to decide which epoch is actually active.
  // The lookup is cached for one refresh interval so a claim burst does not
  // hammer the wallet. A failed lookup throws; callers fail closed.
  async getChainTipHeight ({ force = false } = {}) {
    const now = Date.now()
    if (!force &&
      isSafeNonNegativeInteger(this._tipHeight) &&
      this._tipAt > 0 &&
      (now - this._tipAt) < this.syncMs) {
      return this._tipHeight
    }

    const blockchain = this._blockchainApi()
    if (typeof blockchain.getBlockCount !== 'function') {
      throw new Error('PoolRegistry wallet does not expose bchjs.Blockchain.getBlockCount().')
    }

    const raw = await blockchain.getBlockCount()
    const height = Number(raw)
    if (!isSafeNonNegativeInteger(height)) {
      throw new Error(`PoolRegistry: chain tip height is not a usable block height: ${String(raw)}`)
    }

    this._tipHeight = height
    this._tipAt = now
    return height
  }

  // Freshness decision used by the validation path. A registry that has never
  // synced is stale; so is one whose last success is older than the configured
  // bound, regardless of how recently a failed sync was attempted.
  getFreshness () {
    const now = Date.now()
    const stale = !this.lastSyncAt || (now - this.lastSyncAt) > this.maxStalenessMs

    return {
      lastSyncAt: this.lastSyncAt,
      lastSyncOk: this.lastSyncOk,
      lastError: this.lastError,
      maxStalenessMs: this.maxStalenessMs,
      stale
    }
  }

  getStatus () {
    const freshness = this.getFreshness()
    return {
      lastSyncAt: freshness.lastSyncAt,
      lastSyncOk: freshness.lastSyncOk,
      lastError: freshness.lastError,
      maxStalenessMs: freshness.maxStalenessMs
    }
  }

  // Return the authority address history, filtered to the configured
  // block-height floor. Sorted by height, then txid, for deterministic tests;
  // same-height chain ordering is handled by the parent-link walk, not by this
  // sort.
  async _fetchAuthorityHistory (address) {
    const wallet = this._walletStack()

    let data
    if (typeof wallet.getTransactions === 'function') {
      data = await wallet.getTransactions(address)
    } else if (wallet.ar && typeof wallet.ar.getTransactions === 'function') {
      data = await wallet.ar.getTransactions(address)
    } else {
      throw new Error('PoolRegistry wallet does not expose getTransactions().')
    }

    return historyEntries(data)
      // Registry announcements must be confirmed: height 0 means unconfirmed.
      .filter(entry => entry.height > 0 && entry.height >= this.historyFrom)
      .sort((a, b) => (a.height - b.height) || a.txid.localeCompare(b.txid))
  }

  // Fetch verbose TX data in the wallet's documented 20-txid batches. If one
  // batch is rejected (a single bad txid can poison the whole batch), fall back
  // to per-txid fetches and continue with whatever succeeds. A single bad
  // announcement must not stop the registry from syncing everything else.
  async _fetchTxData (txids) {
    const wallet = this._walletStack()
    const out = []

    for (let i = 0; i < txids.length; i += TX_BATCH_SIZE) {
      const batch = txids.slice(i, i + TX_BATCH_SIZE)

      try {
        const data = await wallet.getTxData(batch)
        out.push(...txDataList(data))
        continue
      } catch (err) {
        console.error(`PoolRegistry: TX batch fetch failed (${err.message}); retrying ${batch.length} txids individually.`)
      }

      for (const txid of batch) {
        try {
          const data = await wallet.getTxData([txid])
          out.push(...txDataList(data))
        } catch (err) {
          console.error(`PoolRegistry: could not fetch TX ${txid}; skipping it. ${err.message}`)
        }
      }
    }

    return out
  }

  async _loadEpochs () {
    const docs = await this.Model.find({}).sort({ validFromHeight: 1 })
    return (docs || []).map(epochFromDoc)
  }

  // Insert the synthetic bootstrap epoch, but only when Mongo has no epochs.
  // It is removed again by any successful on-chain sync (see _syncUnlocked).
  async _ensureSeed (epochs) {
    const seed = this.config.poolRegistrySeed
    if (!seed || epochs.length > 0) return epochs

    const doc = {
      registryTxid: 'seed',
      poolAddress: seed.address,
      validFromHeight: seed.validFromHeight,
      satsPerMb: seed.satsPerMb,
      prevRegistryTxid: ZERO_TXID,
      controllerAddress: this.config.poolRegistryController,
      height: seed.validFromHeight,
      isSeed: true,
      createdAt: new Date()
    }

    await this.Model.findOneAndUpdate(
      { registryTxid: 'seed' },
      doc,
      { upsert: true, new: true, setDefaultsOnInsert: true }
    )

    return this._loadEpochs()
  }

  // A decoded record must fit the Number-based Mongo model. Fail closed (skip)
  // instead of rounding a height or a rate. `announcementHeight` is the TX's own
  // block height: validFromHeight may be in the future (a pre-announcement) but
  // may not be backdated below it, which would retroactively reprice history.
  _validateRecord (decoded, announcementHeight) {
    if (!decoded || typeof decoded !== 'object') {
      throw new Error('decoded record is empty')
    }
    if (!isSafeNonNegativeInteger(decoded.validFromHeight)) {
      throw new Error(`validFromHeight is not a safe non-negative integer: ${String(decoded.validFromHeight)}`)
    }
    if (!Number.isSafeInteger(decoded.satsPerMb) || decoded.satsPerMb <= 0) {
      throw new Error(`satsPerMb is not a safe positive integer: ${String(decoded.satsPerMb)}`)
    }
    if (typeof decoded.poolCashAddr !== 'string' || !decoded.poolCashAddr) {
      throw new Error('poolCashAddr is missing')
    }
    // A pool deposit address is a CashScript P2SH32 contract on mainnet.
    // Accepting a P2PKH or P2SH20 announcement would let an epoch point payments
    // at an address that is not the pool, so fail closed with a distinct reason.
    // The network is checked first: an epoch announced for a testnet/chipnet
    // pool must never validate mainnet claims, so it gets its own reason.
    const pool = decodeMainnetAddress(decoded.poolCashAddr)
    if (pool.type !== 1 || pool.addressType !== 'P2SH32') {
      throw new Error(`poolCashAddr must be a P2SH32 address with a 32-byte hash; got ${pool.addressType} with a ${pool.hash.length / 2}-byte hash`)
    }
    if (typeof decoded.prevRegistryTxid !== 'string' || !/^[0-9a-f]{64}$/.test(decoded.prevRegistryTxid)) {
      throw new Error(`prevRegistryTxid is not a 32-byte hex txid: ${String(decoded.prevRegistryTxid)}`)
    }
    if (isSafeNonNegativeInteger(announcementHeight) && decoded.validFromHeight < announcementHeight) {
      throw new Error(`validFromHeight ${decoded.validFromHeight} is below its own block height ${announcementHeight}`)
    }
  }

  // Fetch the transaction that created the first input's prevout. The API's
  // `vin[0].address` is not proof; this parent output's script is.
  async _fetchParentTx (txid) {
    const wallet = this._walletStack()
    const data = await wallet.getTxData([txid])
    const list = txDataList(data)
    return list.find(tx => tx && String(tx.txid || '').toLowerCase() === txid) || null
  }

  // Interim PS010 §4.2 auth: only the first input's prevout script may authorise
  // an announcement. "Controller somewhere later in the vin list" is not
  // accepted, and neither is an API-reported address: the parent transaction is
  // fetched and its vout[vin.vout] script must be exactly the P2PKH locking
  // script derived from the configured controller address.
  //
  // A missing parent is not authorisation. It is logged and the announcement is
  // skipped: a stalled sync is safe, a wrongly authorised announcement is not.
  // Parent lookups are memoised for the duration of one sync pass.
  //
  // TODO(PS009 v2): replace this with council PS009 v2 approval verification
  // (`ps009v2.validateApproval` + `validateRegistryChain`). The approved datum
  // is the announcement record; no IPFS lookup belongs here. Keep this method
  // as the single auth hook so chain handling does not change.
  async _isAuthorised (txDetails, parentCache = new Map()) {
    const outpoint = firstInputOutpoint(txDetails)
    if (!outpoint) return false

    let parent = parentCache.get(outpoint.txid)
    if (parent === undefined) {
      try {
        parent = await this._fetchParentTx(outpoint.txid)
      } catch (err) {
        parent = null
      }
      parentCache.set(outpoint.txid, parent)
    }

    if (!parent) {
      console.error(`PoolRegistry: parent TX ${outpoint.txid} for the first input could not be fetched; refusing to authorise an announcement (fail closed).`)
      return false
    }

    const parentOut = Array.isArray(parent.vout) ? parent.vout[outpoint.vout] : null
    const scriptHex = scriptHexFromOutput(parentOut)
    if (!scriptHex) {
      console.error(`PoolRegistry: parent TX ${outpoint.txid} has no scriptPubKey.hex at vout ${outpoint.vout}; refusing to authorise an announcement (fail closed).`)
      return false
    }

    // this.controllerScriptHex is derived in the constructor from the
    // mainnet-gated controller address (decodeMainnetAddress), so a parent
    // output paying a testnet-encoded controller with the same hash can never
    // reach this comparison: such a controller cannot construct this adapter.
    return scriptHex.toLowerCase() === this.controllerScriptHex
  }

  // Refresh the registry if the last successful sync is older than the
  // configured interval. Called on boot, on the refresh timer, and before BCH
  // validation. Validation passes force:false and separately enforces the
  // bounded staleness clock.
  async ensureFresh ({ force = false } = {}) {
    if (!this.enabled) return false

    if (!force && this.lastSyncAt && (Date.now() - this.lastSyncAt) < this.syncMs) {
      return false
    }

    await this.syncFromAuthority()
    return true
  }

  async syncFromAuthority () {
    if (!this.enabled) {
      return { enabled: false, accepted: 0, scanned: 0, epochs: [] }
    }

    // Coalesce concurrent callers (boot + timer + claim validation).
    if (this.syncPromise) return this.syncPromise

    this.syncPromise = this._syncUnlocked()
      .then(result => {
        // Only a completed sync advances the freshness clock.
        this.lastSyncAt = Date.now()
        this.lastSyncOk = true
        this.lastError = null
        return result
      })
      .catch(err => {
        this.lastSyncOk = false
        this.lastError = err && err.message ? err.message : String(err)
        throw err
      })
      .finally(() => { this.syncPromise = null })

    return this.syncPromise
  }

  async _syncUnlocked () {
    const controller = this.config.poolRegistryController
    if (!controller) return { enabled: false, accepted: 0, scanned: 0, epochs: [] }

    const history = await this._fetchAuthorityHistory(controller)

    let epochs = await this._loadEpochs()
    let seedPresent = epochs.some(epoch => epoch.registryTxid === 'seed')

    // Bootstrap only: seed when Mongo is empty.
    if (epochs.length === 0) {
      epochs = await this._ensureSeed(epochs)
      seedPresent = epochs.some(epoch => epoch.registryTxid === 'seed')
    }

    // The chain tip ignores the synthetic seed: it is not an on-chain txid.
    let tip = null
    for (let i = epochs.length - 1; i >= 0; i--) {
      if (epochs[i].registryTxid !== 'seed') {
        tip = epochs[i]
        break
      }
    }

    const known = new Set(epochs.map(epoch => epoch.registryTxid))
    const candidates = history.filter(entry => !known.has(entry.txid))

    // Decode, validate and authenticate every candidate first. The parent-link
    // walk below is then independent of address-history order; this is what
    // lets two announcements mined in the same block resolve parent -> child.
    const records = []
    if (candidates.length > 0) {
      const txDetails = await this._fetchTxData(candidates.map(entry => entry.txid))
      const detailsByTxid = new Map()
      for (const details of txDetails) {
        if (details && details.txid) detailsByTxid.set(String(details.txid).toLowerCase(), details)
      }

      // Parent lookups are memoised within this sync pass only. A parent TX is
      // immutable, so one fetch is enough even when several announcements spend
      // from it.
      const parentCache = new Map()

      for (const candidate of candidates) {
        const details = detailsByTxid.get(candidate.txid)
        if (!details) {
          console.error(`PoolRegistry: no TX data for authority-history TX ${candidate.txid}; skipping.`)
          continue
        }

        const scriptHex = txScriptHex(details)
        if (!isPsP1(scriptHex)) continue

        let decoded
        try {
          decoded = decodeAnnouncement(scriptHex)
        } catch (err) {
          console.error(`PoolRegistry: malformed PSP1 announcement in TX ${candidate.txid}: ${err.message}. Skipping.`)
          continue
        }
        if (!decoded) continue

        try {
          this._validateRecord(decoded, candidate.height)
        } catch (err) {
          console.error(`PoolRegistry: invalid PSP1 record in TX ${candidate.txid}: ${err.message}. Skipping.`)
          continue
        }

        if (!(await this._isAuthorised(details, parentCache))) {
          console.error(`PoolRegistry: TX ${candidate.txid} is a PSP1 announcement but its first input is not the configured controller ${controller}. Rejecting.`)
          continue
        }

        records.push({
          txid: candidate.txid,
          height: candidate.height,
          decoded,
          prev: decoded.prevRegistryTxid.toLowerCase()
        })
      }
    }

    // Deterministic parent-link follow: children keyed by prevRegistryTxid.
    const childrenByPrev = new Map()
    for (const record of records) {
      if (!childrenByPrev.has(record.prev)) childrenByPrev.set(record.prev, [])
      childrenByPrev.get(record.prev).push(record)
    }

    const processed = new Set()
    let accepted = 0

    while (true) {
      const expectedPrev = tip ? tip.registryTxid.toLowerCase() : ZERO_TXID
      const children = childrenByPrev.get(expectedPrev) || []
      if (children.length === 0) break

      // Total order, independent of address-history order. If a tip has more
      // than one child, a fork exists: accept one deterministic child and log
      // the rest. Every child is marked processed so the fork is not also
      // reported as a chain gap.
      children.sort((a, b) => (a.height - b.height) || a.txid.localeCompare(b.txid))
      for (const child of children) processed.add(child.txid)

      if (children.length > 1) {
        const rejected = children.slice(1).map(child => child.txid).join(', ')
        console.error(`PoolRegistry: forked tip at ${tip ? tip.registryTxid : ZERO_TXID}. Accepting deterministic child ${children[0].txid}; rejecting ${rejected}.`)
      }

      const child = children[0]
      if (tip && child.decoded.validFromHeight <= tip.validFromHeight) {
        console.error(`PoolRegistry: TX ${child.txid} is not monotonic (validFromHeight ${child.decoded.validFromHeight} <= tip ${tip.validFromHeight}). Rejecting.`)
        break
      }

      const doc = {
        registryTxid: child.txid,
        poolAddress: child.decoded.poolCashAddr,
        validFromHeight: child.decoded.validFromHeight,
        satsPerMb: child.decoded.satsPerMb,
        prevRegistryTxid: child.decoded.prevRegistryTxid,
        controllerAddress: controller,
        height: child.height,
        isSeed: false,
        createdAt: new Date()
      }

      await this.Model.findOneAndUpdate(
        { registryTxid: doc.registryTxid },
        doc,
        { upsert: true, new: true, setDefaultsOnInsert: true }
      )

      epochs.push(epochFromDoc(doc))
      tip = doc
      accepted++
    }

    // Anything not reachable from the accepted tip is either an orphan with an
    // unknown parent or a branch behind a fork. Log it loudly instead of
    // silently ignoring it.
    for (const record of records) {
      if (processed.has(record.txid)) continue
      console.error(`PoolRegistry: chain gap or unknown parent for TX ${record.txid}: prevRegistryTxid ${record.prev}, expected ${tip ? tip.registryTxid : ZERO_TXID}. Rejecting.`)
    }

    // Seed policy: the seed is a bootstrap placeholder only. Once an on-chain
    // sync has succeeded, even with zero announcements, it is not a safe source
    // of truth and must never validate a claim again. Claims fail closed until
    // a real on-chain epoch is announced.
    if (seedPresent) {
      await this.Model.deleteMany({ registryTxid: 'seed' })
      epochs = epochs.filter(epoch => epoch.registryTxid !== 'seed')
      seedPresent = false
    }

    return {
      enabled: true,
      accepted,
      scanned: history.length,
      epochs
    }
  }

  // Latest non-seed epoch at or below a height. Used only to defend against a
  // seed row surviving next to real on-chain epochs (for example after a
  // partial migration): once any on-chain epoch exists, a seed must never win.
  async _onChainEpochAtOrBelow (height) {
    const epochs = await this._loadEpochs()
    let found = null
    for (const epoch of epochs) {
      if (!epoch.isSeed && epoch.validFromHeight <= height) found = epoch
    }
    return found
  }

  // Resolve the latest epoch whose validFromHeight is <= the claim height.
  // The epoch interval is [H_i, H_{i+1}); the latest epoch is unbounded.
  async getEpochAtHeight (height) {
    if (!this.enabled) return null
    if (!isSafeNonNegativeInteger(height)) return null

    const doc = await this.Model.findOne({
      validFromHeight: { $lte: height }
    }).sort({ validFromHeight: -1 })
    const epoch = epochFromDoc(doc)

    if (epoch && epoch.isSeed) {
      const epochs = await this._loadEpochs()
      if (epochs.some(item => !item.isSeed)) {
        return this._onChainEpochAtOrBelow(height)
      }
    }

    return epoch
  }

  // The epoch active at the current chain tip. A pre-announced future epoch is
  // stored (and will become current at its validFromHeight) but must never be
  // served to clients while the tip is below it. Unknown tip = fail closed.
  async getCurrentEpoch () {
    if (!this.enabled) return null

    let tip
    try {
      // Serving path: always read the live tip. A cached tip could still be
      // below a newly active validFromHeight and make clients pay the previous
      // pool address after a rotation.
      tip = await this.getChainTipHeight({ force: true })
    } catch (err) {
      const tipErr = new Error(`Pool registry current chain tip is unknown (${err.message}). Refusing to resolve the current epoch.`)
      tipErr.code = 'POOL_REGISTRY_TIP_UNKNOWN'
      throw tipErr
    }

    const doc = await this.Model.findOne({
      validFromHeight: { $lte: tip }
    }).sort({ validFromHeight: -1 })
    const epoch = epochFromDoc(doc)

    if (epoch && epoch.isSeed) {
      const epochs = await this._loadEpochs()
      if (epochs.some(item => !item.isSeed)) {
        return this._onChainEpochAtOrBelow(tip)
      }
    }

    return epoch
  }

  async list () {
    if (!this.enabled) return []

    const epochs = await this._loadEpochs()
    return epochs
  }

  // Boot the registry: one refresh now, then on the configured timer. A failed
  // refresh is logged but never crashes the pin service; claims fail closed
  // while the registry is unavailable.
  async start () {
    if (!this.enabled) return false

    try {
      await this.ensureFresh({ force: true })
    } catch (err) {
      console.error('PoolRegistry: initial sync failed. Claims will fail closed until a later sync succeeds: ', err.message)
    }

    if (this.timer) clearInterval(this.timer)
    this.timer = setInterval(() => {
      this.ensureFresh({ force: true })
        .catch(err => console.error('PoolRegistry: periodic sync failed: ', err.message))
    }, this.syncMs)

    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref()

    return true
  }

  stop () {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}

export default PoolRegistry
