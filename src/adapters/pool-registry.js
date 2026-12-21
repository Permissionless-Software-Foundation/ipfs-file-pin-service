/*
  Pool registry adapter (PS010 infra-changes deliverable #4).

  The pin-service is statically configured in Phase 1. This adapter adds the
  opt-in registry tier: it mirrors PSP1 announcements from an authority address
  into Mongo, keeps their chain links, and resolves the epoch that was active
  at a claim's block height.

  This module never signs or broadcasts a transaction. It only reads the wallet
  address history the service already uses (`getTransactions` / `getTxData` on
  minimal-slp-wallet), the wallet's block-header API, and writes Mongo
  documents.

  Auth is tiered (PS009 v2 council migration, Phase 2):

    interim  - the PS010 §4.2 bootstrap tier: the first input's prevout script
               must equal the P2PKH script of POOL_REGISTRY_CONTROLLER.
    council  - the PS009 v2 long-term tier: the first input's prevout script
               must equal the council P2SH script (built once at construction
               from the pinned redeem script), and an on-chain Approval
               Transaction that references the announcement and carries a
               verified n-of-m council multisig spend must exist.
    both     - transition tier: either rule may authorise (the acceptance
               records WHICH rule did).

  The tier is read per auth decision by readAuthTier(): the optional
  POOL_REGISTRY_AUTH_TIER_FILE overrides the (start-pinned) environment
  variable, so a rollback flip does not need a container restart.

  `_isAuthorised()` stays the single auth hook: chain handling, epoch
  resolution and the parent-link walk are identical for every tier.
*/

// Shared PS010 registry codec. Decode is imported, never reimplemented.
// Imported from the package entry point: psffpp-payments exports only '.',
// './package.json', './artifacts/*' and './contracts/*'.
import {
  decodeAnnouncement,
  isPsP1,
  ZERO_TXID
} from 'psffpp-payments'

// PS009 v2 reference helpers (approval record parsing + the BCH script
// interpreter check of an n-of-m council spend). Consensus/signature logic is
// imported from the reference implementation, never reimplemented here.
import { ps009v2 } from 'psf-multisig-approval'

// Global npm libraries
import bitcore from '@chris.troutner/bitcore-lib-cash'

// Node builtins
import { readFileSync } from 'fs'

// Local libraries
import config from '../../config/index.js'
import PoolRegistryModel from './localdb/models/pool-registry.js'
import { decodeMainnetAddress } from '../use-cases/bch-payment.js'

const TX_BATCH_SIZE = 20

// PS009 v2 auth tiers. Keep in sync with POOL_REGISTRY_AUTH_TIERS in
// config/env/common.js (that is where the startup value is validated).
const AUTH_TIERS = ['interim', 'both', 'council']

// The tier file is re-read at most once per second, so a burst of announcements
// in one sync pass does not stat/read it per candidate, but an operator's flip
// still takes effect on the next auth decision.
const TIER_CACHE_MS = 1000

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

// Satoshis of a prevout output. bch-api reports `value` in BCH; the BCH FORKID
// sighash needs the integer satoshi amount, so a missing/unusable amount is
// null and the caller fails closed rather than guessing.
function outputSatoshis (vout) {
  if (!vout || typeof vout !== 'object') return null
  if (Number.isInteger(vout.satoshis)) return vout.satoshis > 0 ? vout.satoshis : null
  if (Number.isFinite(vout.value)) {
    const sats = Math.round(vout.value * 1e8)
    return Number.isSafeInteger(sats) && sats > 0 ? sats : null
  }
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
    // Audit trail for the council migration: which auth rule authorised this
    // epoch and the council approval that did it (when applicable).
    councilAddress: doc.councilAddress || null,
    authTier: doc.authTier || null,
    approvalTxid: doc.approvalTxid || null,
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

    // Either env set alone enables the adapter: the interim controller env, or
    // the PS009 v2 council env pair. It is disabled only when both are absent
    // (today's behavior). Whether an announcement can actually be authorised
    // is decided per decision by the auth tier (see readAuthTier()).
    this.enabled = !!(this.config.poolRegistryController ||
      this.config.poolRegistryCouncilAddress ||
      this.config.poolRegistryCouncilRedeemScript)

    // Auth tier validated at construction (start-pinned fallback for
    // readAuthTier(); the env/file values are re-read per decision).
    const startTierRaw = this.config.poolRegistryAuthTier
    const startTier = startTierRaw === undefined || startTierRaw === null || startTierRaw === ''
      ? 'interim'
      : String(startTierRaw).trim().toLowerCase()
    if (!AUTH_TIERS.includes(startTier)) {
      throw new Error(`POOL_REGISTRY_AUTH_TIER must be one of: ${AUTH_TIERS.join(', ')}. Received: ${this.config.poolRegistryAuthTier}`)
    }
    this.startTier = startTier
    this._tierCache = null
    this._lastCounters = null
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
    this.councilAddress = null
    this.normalizedCouncil = null
    this.councilRedeemScriptHex = null
    this.councilScriptHex = null

    // Immutable blockhash -> height lookups are memoised. The chain tip is
    // cached for one refresh interval because it does move.
    this._blockHeightCache = new Map()
    this._tipHeight = null
    this._tipAt = 0

    if (this.config.poolRegistryController) {
      // Config already validates this at startup. Keep the guard here too so a
      // programmatic config cannot silently enable an unusable controller.
      //
      // The controller is mainnet-gated: decodeMainnetAddress() throws for any
      // non-bitcoincash: prefix. This matters for auth, not just for display: a
      // bchtest:/bchreg: address with the same 20-byte hash derives the identical
      // P2PKH locking script, so a testnet-encoded controller would satisfy the
      // first-vin proof below. The script compared by _isAuthorisedInterim() is
      // derived from this gated decode and nothing else.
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
    }

    if (this.config.poolRegistryCouncilAddress || this.config.poolRegistryCouncilRedeemScript) {
      // PS009 v2 council auth (council migration Phase 1). The address and the
      // pinned redeem script are an all-or-nothing pair, mainnet-only, and the
      // address payload MUST equal the hash160 of the pinned redeem script.
      // Config already enforces this; the guard is repeated here so a
      // programmatic config cannot enable a council that does not exist.
      const councilAddress = this.config.poolRegistryCouncilAddress
      const councilRedeemScriptRaw = this.config.poolRegistryCouncilRedeemScript

      if (!councilAddress || !councilRedeemScriptRaw) {
        throw new Error('POOL_REGISTRY_COUNCIL_ADDRESS and POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT must be set together (all-or-nothing): the council address is only trusted when its hash160 matches the pinned redeem script. Refusing to enable the pool registry.')
      }

      let council
      try {
        council = decodeMainnetAddress(councilAddress)
      } catch (err) {
        throw new Error(`POOL_REGISTRY_COUNCIL_ADDRESS must be a mainnet-only (bitcoincash:) P2SH address: ${err.message}. Refusing to enable the pool registry.`)
      }
      if (council.type !== 1 || council.hash.length !== 40) {
        throw new Error(`POOL_REGISTRY_COUNCIL_ADDRESS must be a mainnet P2SH20 (script-hash, 20-byte payload) address; got ${council.addressType} with a ${council.hash.length / 2}-byte hash. Refusing to enable the pool registry.`)
      }

      const redeemScript = String(councilRedeemScriptRaw).trim()
      if (redeemScript !== redeemScript.toLowerCase() || !/^[0-9a-f]+$/.test(redeemScript) || redeemScript.length % 2 !== 0) {
        throw new Error('POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT must be a lowercase hex string. Refusing to enable the pool registry.')
      }
      if (!redeemScript.startsWith('52') || !redeemScript.endsWith('ae')) {
        throw new Error('POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT must be a 2-of-3 multisig redeem script: OP_2 (52) ... OP_CHECKMULTISIG (ae). Refusing to enable the pool registry.')
      }
      try {
        new bitcore.Script(redeemScript) // eslint-disable-line no-new
      } catch (err) {
        throw new Error(`POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT does not decode as a valid script: ${err.message}. Refusing to enable the pool registry.`)
      }

      // The integrity check that binds the two envs together (fail closed).
      const scriptHash = bitcore.crypto.Hash.sha256ripemd160(Buffer.from(redeemScript, 'hex')).toString('hex')
      if (scriptHash !== council.hash) {
        throw new Error(`POOL_REGISTRY_COUNCIL_ADDRESS payload ${council.hash} is not the hash160 of POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT (${scriptHash}). Refusing to enable the pool registry (fail closed).`)
      }

      this.councilAddress = councilAddress
      this.normalizedCouncil = council.lockingPayload
      this.councilRedeemScriptHex = redeemScript
      // The P2SH locking script of the council, built ONCE here from the pinned
      // redeem script's hash160. Auth byte-compares against this value and never
      // re-derives it per call.
      this.councilScriptHex = `a914${scriptHash}87`
    }

    if (this.enabled) {
      // The optional bootstrap seed is a pool address, so it is mainnet-only too:
      // a seed announced for another network must never be stored, because a
      // stored epoch can validate claims.
      const seedAddress = this.config.poolRegistrySeed && this.config.poolRegistrySeed.address
      if (seedAddress) {
        let seed
        try {
          seed = decodeMainnetAddress(seedAddress)
        } catch (err) {
          throw new Error(`POOL_REGISTRY_SEED_ADDRESS must be a mainnet pool address: ${err.message}.`)
        }
        // A stored seed epoch can validate claims until the first successful sync
        // deletes it, so the seed must satisfy the same P2SH32 rule as announced
        // records (_validateRecord). Accepting a P2PKH or P2SH20 seed would let
        // claims be pointed at an address that is not a CashScript pool.
        if (seed.type !== 1 || seed.addressType !== 'P2SH32') {
          throw new Error(`POOL_REGISTRY_SEED_ADDRESS must be a mainnet CashScript P2SH32 pool address with a 32-byte hash; got ${seed.addressType} with a ${seed.hash.length / 2}-byte hash.`)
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
    this.readAuthTier = this.readAuthTier.bind(this)
    this._isAuthorised = this._isAuthorised.bind(this)
    this._isAuthorisedInterim = this._isAuthorisedInterim.bind(this)
    this._isAuthorisedCouncil = this._isAuthorisedCouncil.bind(this)
    this._findCouncilApproval = this._findCouncilApproval.bind(this)
    this._verifyCouncilApproval = this._verifyCouncilApproval.bind(this)
    this._getParentTx = this._getParentTx.bind(this)
    this._getTxDetails = this._getTxDetails.bind(this)
    this._councilHistory = this._councilHistory.bind(this)
    this._authorityAddresses = this._authorityAddresses.bind(this)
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
      maxStalenessMs: freshness.maxStalenessMs,
      // Authorisation surface for the transition window: the tier in force for
      // the next decision (read now, so a file flip is visible) and the per-tier
      // counters of the last completed sync.
      authTier: this.readAuthTier(),
      acceptedByTier: this._lastCounters ? { ...this._lastCounters.acceptedByTier } : { interim: 0, council: 0 },
      skippedByTier: this._lastCounters ? { ...this._lastCounters.skippedByTier } : { interim: 0, council: 0 }
    }
  }

  // Raw address history for one address, filtered to confirmed transactions
  // (height 0 means unconfirmed) and sorted by height, then txid, ascending.
  // Same-height chain ordering is handled by the parent-link walk, not by this
  // sort. An unrecognised response shape throws.
  async _fetchAddressHistory (address) {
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
      // Registry announcements and Approval Transactions must be confirmed:
      // height 0 means unconfirmed.
      .filter(entry => entry.height > 0)
      .sort((a, b) => (a.height - b.height) || a.txid.localeCompare(b.txid))
  }

  // Return the authority address history, filtered to the configured
  // block-height floor.
  async _fetchAuthorityHistory (address) {
    return (await this._fetchAddressHistory(address))
      .filter(entry => entry.height >= this.historyFrom)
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

    // Config already validates this at startup. Keep the guard here too so a
    // programmatic config cannot bypass the constructor check and store a
    // non-P2SH32 seed epoch that validates claims.
    let seedDecoded
    try {
      seedDecoded = decodeMainnetAddress(seed.address)
    } catch (err) {
      throw new Error(`POOL_REGISTRY_SEED_ADDRESS must be a mainnet pool address: ${err.message}.`)
    }
    if (seedDecoded.type !== 1 || seedDecoded.addressType !== 'P2SH32') {
      throw new Error(`POOL_REGISTRY_SEED_ADDRESS must be a mainnet CashScript P2SH32 pool address with a 32-byte hash; got ${seedDecoded.addressType} with a ${seedDecoded.hash.length / 2}-byte hash.`)
    }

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

  // Parent-TX lookup memoised for the duration of one sync pass. A parent TX is
  // immutable, so one fetch is enough even when several announcements (or an
  // Approval Transaction) spend from it. A failed fetch is cached as null so a
  // transient error cannot turn into an authorisation.
  async _getParentTx (txid, parentCache) {
    let parent = parentCache.get(txid)
    if (parent === undefined) {
      try {
        parent = await this._fetchParentTx(txid)
      } catch (err) {
        parent = null
      }
      parentCache.set(txid, parent)
    }
    return parent
  }

  // Fetch verbose TX data for one txid, memoised per sync pass. Returns null
  // (never throws) when the TX cannot be fetched: callers fail closed.
  async _getTxDetails (txid, caches = {}) {
    if (!caches.txDetails) caches.txDetails = new Map()
    if (caches.txDetails.has(txid)) return caches.txDetails.get(txid)

    let tx = null
    try {
      const list = txDataList(await this._fetchTxData([txid]))
      tx = list.find(entry => entry && String(entry.txid || '').toLowerCase() === txid) || null
    } catch (err) {
      tx = null
    }

    caches.txDetails.set(txid, tx)
    return tx
  }

  // Council address history, fetched at most once per sync pass (the Approval
  // Transaction discovery walks it for every candidate announcement).
  async _councilHistory (caches = {}) {
    if (caches.councilHistory) return caches.councilHistory
    caches.councilHistory = await this._fetchAuthorityHistory(this.councilAddress)
    return caches.councilHistory
  }

  // Resolve the auth tier for one auth decision.
  //
  // Order:
  //   1. POOL_REGISTRY_AUTH_TIER_FILE (when configured): the trimmed file
  //      content overrides everything. This is the RESTARTLESS path: docker
  //      env vars are start-pinned, so editing this file is the only way to
  //      flip the tier (e.g. the council -> interim rollback) without
  //      recreating the container.
  //   2. process.env.POOL_REGISTRY_AUTH_TIER (what the container started with).
  //   3. The value validated at construction (this.startTier, default interim).
  //
  // The file is re-read at most once per TIER_CACHE_MS (1s), so a burst of
  // announcements in one sync pass does not stat/read it per candidate while a
  // flip still takes effect on the next auth decision. An unreadable file or an
  // unknown tier value is logged and ignored: the fallback never widens
  // authority beyond the start-pinned tier.
  readAuthTier () {
    const now = Date.now()
    if (this._tierCache && (now - this._tierCache.at) < TIER_CACHE_MS) return this._tierCache.tier

    let tier = null
    let source = null

    const file = this.config.poolRegistryAuthTierFile
    if (file) {
      try {
        const raw = readFileSync(file, 'utf8').trim().toLowerCase()
        if (raw && AUTH_TIERS.includes(raw)) {
          tier = raw
          source = 'file'
        } else if (raw) {
          console.error(`PoolRegistry: POOL_REGISTRY_AUTH_TIER_FILE (${file}) contains an unknown auth tier "${raw}"; ignoring the file override.`)
        }
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          console.error(`PoolRegistry: could not read POOL_REGISTRY_AUTH_TIER_FILE (${file}): ${err && err.message ? err.message : err}. Using the start-pinned tier.`)
        }
      }
    }

    if (!tier) {
      const raw = process.env.POOL_REGISTRY_AUTH_TIER
        ? String(process.env.POOL_REGISTRY_AUTH_TIER).trim().toLowerCase()
        : ''
      if (raw && AUTH_TIERS.includes(raw)) {
        tier = raw
        source = 'env'
      } else if (raw) {
        console.error(`PoolRegistry: POOL_REGISTRY_AUTH_TIER contains an unknown auth tier "${raw}"; using the start-pinned tier.`)
      }
    }

    if (!tier) {
      tier = this.startTier
      source = 'start'
    }

    this._tierCache = { tier, source, at: now }
    return tier
  }

  // Which authority address histories hold candidate announcements for a tier.
  // An announcement spends the authority's UTXO in its first input, so it
  // appears in that authority's address history: the interim rule mirrors the
  // controller's history, the council rule mirrors the council's, and `both`
  // mirrors both.
  _authorityAddresses (tier) {
    const addresses = []
    if (this.config.poolRegistryController && (tier === 'interim' || tier === 'both')) {
      addresses.push(this.config.poolRegistryController)
    }
    if (this.councilAddress && (tier === 'council' || tier === 'both')) {
      addresses.push(this.councilAddress)
    }
    return addresses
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
  async _isAuthorisedInterim (txDetails, parentCache = new Map()) {
    const outpoint = firstInputOutpoint(txDetails)
    if (!outpoint) return false

    const parent = await this._getParentTx(outpoint.txid, parentCache)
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

    // No controller env means no interim script to compare against: the interim
    // rule accepts nothing (tier=interim with only council envs configured).
    if (!this.controllerScriptHex) return false

    // this.controllerScriptHex is derived in the constructor from the
    // mainnet-gated controller address (decodeMainnetAddress), so a parent
    // output paying a testnet-encoded controller with the same hash can never
    // reach this comparison: such a controller cannot construct this adapter.
    return scriptHex.toLowerCase() === this.controllerScriptHex
  }

  // Verify one candidate Approval Transaction against the pinned council P2SH
  // script. Two things are proven, both fail closed:
  //   1. its first input spends a UTXO locked by the council P2SH script
  //      (byte compare of the prevout script, same shape as the interim rule);
  //   2. that spend passes the BCH script interpreter against the pinned P2SH
  //      script, which enforces the pinned redeem script's own n-of-m threshold
  //      cryptographically (ps009v2.verifyMultisigSpend). Signatures are never
  //      counted, and a non-council signer cannot contribute a valid signature.
  async _verifyCouncilApproval (tx, parentCache = new Map()) {
    const outpoint = firstInputOutpoint(tx)
    if (!outpoint) return { ok: false, reason: 'its first input has no usable prevout' }

    const parent = await this._getParentTx(outpoint.txid, parentCache)
    if (!parent) {
      return { ok: false, reason: `the parent TX ${outpoint.txid} for its first input could not be fetched` }
    }

    const parentOut = Array.isArray(parent.vout) ? parent.vout[outpoint.vout] : null
    const prevScript = scriptHexFromOutput(parentOut)
    if (!prevScript) {
      return { ok: false, reason: `the parent TX ${outpoint.txid} has no scriptPubKey at vout ${outpoint.vout}` }
    }
    if (prevScript.toLowerCase() !== this.councilScriptHex) {
      return { ok: false, reason: `its first input does not spend the council P2SH script ${this.councilScriptHex}` }
    }

    const satoshis = outputSatoshis(parentOut)
    if (!satoshis) {
      return { ok: false, reason: 'its prevout amount is unknown, so the BCH FORKID sighash cannot be checked' }
    }

    const txHex = typeof tx.hex === 'string' && tx.hex.length > 0 ? tx.hex : null
    if (!txHex) {
      return { ok: false, reason: 'its raw transaction hex is missing, so the council signatures cannot be verified' }
    }

    let verification
    try {
      verification = ps009v2.verifyMultisigSpend({
        txHex,
        inputIndex: 0,
        scriptPubKeyHex: this.councilScriptHex,
        satoshis
      })
    } catch (err) {
      return { ok: false, reason: `its multisig spend could not be evaluated (${err.message})` }
    }

    if (!verification.valid) {
      return { ok: false, reason: `its multisig spend failed script verification (${verification.reason}${verification.error ? ': ' + verification.error : ''})` }
    }

    return { ok: true }
  }

  // Find the on-chain Approval Transaction for one announcement. BOUNDED SCAN:
  // the council address history is walked DESCENDING from the chain tip and the
  // walk STOPS at the announcement's own block height, because an approving AT
  // cannot precede the announcement it approves. Per-decision cost therefore
  // stays flat as the council history grows.
  //
  // The lookup is cached per announcement txid for the sync pass (caches.approvals),
  // so an announcement is never scanned twice in one pass. The result records a
  // human-readable reason when no valid AT was found.
  async _findCouncilApproval ({ announcementTxid, announcementHeight, parentCache = new Map(), caches = {} }) {
    if (!caches.approvals) caches.approvals = new Map()
    const cached = caches.approvals.get(announcementTxid)
    if (cached !== undefined) return cached

    const result = { match: null, reason: null }

    let history
    try {
      history = await this._councilHistory(caches)
    } catch (err) {
      result.reason = `the council address history could not be fetched (${err.message})`
      caches.approvals.set(announcementTxid, result)
      return result
    }

    let reason = 'no APPROVAL transaction in the council address history references this announcement'

    for (let i = history.length - 1; i >= 0; i--) {
      const entry = history[i]
      // THE BOUND: nothing below the announcement's own height can be an
      // approval of it, so the walk stops here.
      if (entry.height < announcementHeight) break
      // The announcement itself is in the council history (its first input
      // spends a council UTXO); it carries a PSP1 record, not an APPROVAL one.
      if (entry.txid === announcementTxid) continue

      const tx = await this._getTxDetails(entry.txid, caches)
      if (!tx) {
        reason = `TX ${entry.txid} in the council address history could not be fetched`
        continue
      }

      let record
      try {
        record = ps009v2.parseApprovalRecord(tx)
      } catch (err) {
        reason = `TX ${entry.txid} carries a malformed APPROVAL record (${err.message})`
        continue
      }
      if (!record) continue

      if (record.updateTxid.toLowerCase() !== announcementTxid) {
        reason = `the APPROVAL transaction ${entry.txid} references a different Update Transaction (${record.updateTxid})`
        continue
      }

      const verification = await this._verifyCouncilApproval(tx, parentCache)
      if (!verification.ok) {
        reason = `candidate Approval Transaction ${entry.txid} was refused: ${verification.reason}`
        console.error(`PoolRegistry: candidate Approval Transaction ${entry.txid} for announcement TX ${announcementTxid} was refused: ${verification.reason}.`)
        continue
      }

      result.match = {
        atTxid: entry.txid.toLowerCase(),
        atHeight: entry.height,
        record
      }
      break
    }

    if (!result.match) result.reason = reason
    caches.approvals.set(announcementTxid, result)
    return result
  }

  // PS009 v2 council auth (PS010 §4.2 long-term tier). An announcement is
  // authorised iff BOTH hold:
  //   1. its first input's prevout script byte-equals the council P2SH locking
  //      script built once at construction from the pinned redeem script;
  //   2. an on-chain Approval Transaction exists in the council address history
  //      that references this announcement's txid (OP_RETURN `APPROVAL <txid>`)
  //      and whose council multisig spend verifies against the pinned script.
  // Fail closed at every step: no council configured, no parent, no height to
  // bound the scan, no AT, or an AT that does not verify all refuse.
  async _isAuthorisedCouncil (txDetails, parentCache = new Map(), context = {}) {
    if (!this.councilScriptHex || !this.councilAddress) {
      console.error('PoolRegistry: no council is configured (POOL_REGISTRY_COUNCIL_ADDRESS / POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT); refusing to authorise an announcement under the council rule (fail closed).')
      return false
    }

    const outpoint = firstInputOutpoint(txDetails)
    if (!outpoint) return false

    const parent = await this._getParentTx(outpoint.txid, parentCache)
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

    // Rule 1: the announcement's first input must spend the council P2SH script
    // (byte compare against the script built once at construction).
    if (scriptHex.toLowerCase() !== this.councilScriptHex) return false

    const announcementTxid = String(context.txid || (txDetails && txDetails.txid) || '').toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(announcementTxid)) {
      console.error('PoolRegistry: the announcement txid is unknown; refusing to authorise an announcement under the council rule (fail closed).')
      return false
    }

    const rawHeight = context.height !== undefined && context.height !== null
      ? context.height
      : (txDetails && (txDetails.height !== undefined ? txDetails.height : txDetails.blockheight))
    const announcementHeight = Number(rawHeight)
    if (!isSafeNonNegativeInteger(announcementHeight) || announcementHeight <= 0) {
      console.error(`PoolRegistry: announcement TX ${announcementTxid} has no usable block height (${String(rawHeight)}), so the Approval Transaction scan cannot be bounded; refusing to authorise (fail closed).`)
      return false
    }

    const approval = await this._findCouncilApproval({
      announcementTxid,
      announcementHeight,
      parentCache,
      caches: context.caches || {}
    })

    if (!approval.match) {
      console.error(`PoolRegistry: no valid PS009 v2 Approval Transaction for announcement TX ${announcementTxid} in the council address history ${this.councilAddress}: ${approval.reason}. Refusing to authorise (fail closed).`)
      return false
    }

    return true
  }

  // Single auth hook. Dispatches by the auth tier read for this decision:
  //   interim - interim rule only (today's behavior, default)
  //   council - council rule only
  //   both    - interim first (cheap), then council; the acceptance records
  //             WHICH rule accepted so the sync-log marker is unambiguous.
  //
  // Returns { accepted: false } or { accepted: true, tier, approvalTxid? }.
  // Chain handling never enters here: it stays identical for every tier.
  async _isAuthorised (txDetails, parentCache = new Map(), context = {}) {
    const tier = this.readAuthTier()

    if (tier === 'council') {
      const accepted = await this._isAuthorisedCouncil(txDetails, parentCache, context)
      return accepted ? { accepted: true, tier: 'council', approvalTxid: this._lastCouncilApprovalTxid(context) } : { accepted: false }
    }

    if (tier === 'both') {
      if (await this._isAuthorisedInterim(txDetails, parentCache)) {
        return { accepted: true, tier: 'interim' }
      }
      const accepted = await this._isAuthorisedCouncil(txDetails, parentCache, context)
      return accepted ? { accepted: true, tier: 'council', approvalTxid: this._lastCouncilApprovalTxid(context) } : { accepted: false }
    }

    // tier === 'interim' (default): today's behavior, unchanged.
    if (await this._isAuthorisedInterim(txDetails, parentCache)) {
      return { accepted: true, tier: 'interim' }
    }
    return { accepted: false }
  }

  // The Approval Transaction txid recorded by the council lookup that just
  // succeeded (cached per announcement txid for the sync pass).
  _lastCouncilApprovalTxid (context = {}) {
    const txid = String(context.txid || '').toLowerCase()
    const caches = context.caches
    const entry = caches && caches.approvals ? caches.approvals.get(txid) : null
    return (entry && entry.match && entry.match.atTxid) || null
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
        if (result && result.acceptedByTier) {
          this._lastCounters = {
            acceptedByTier: { ...result.acceptedByTier },
            skippedByTier: { ...result.skippedByTier }
          }
        }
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
    const tierCounters = {
      acceptedByTier: { interim: 0, council: 0 },
      skippedByTier: { interim: 0, council: 0 }
    }

    if (!this.enabled) {
      return { enabled: false, accepted: 0, scanned: 0, ...tierCounters, tier: this.startTier, epochs: [] }
    }

    // Per-decision tier read (see readAuthTier()). A file-based tier flip takes
    // effect here without a container restart.
    const tier = this.readAuthTier()
    const controller = this.config.poolRegistryController
    const controllerLabel = controller || '(not configured)'
    const authorities = this._authorityAddresses(tier)

    if (authorities.length === 0) {
      // Example: tier=interim with only the council env pair configured, or
      // tier=council with only the controller configured. Nothing can be
      // authorised under this tier, so there is nothing to scan. The seed (if
      // any) is left untouched: a misconfigured tier must not retire it.
      console.error(`PoolRegistry: auth tier "${tier}" has no configured authority address (controller: ${controller ? 'set' : 'unset'}, council: ${this.councilAddress ? 'set' : 'unset'}); nothing can be authorised until the tier or the configuration is fixed.`)
      return {
        enabled: true,
        accepted: 0,
        scanned: 0,
        ...tierCounters,
        tier,
        epochs: await this._loadEpochs()
      }
    }

    // Candidate announcements come from the address history of each authority
    // that the current tier can accept (controller for interim/both, council
    // for council/both). The same TX can be in more than one history, so the
    // merge is de-duplicated by txid and re-sorted like before.
    const merged = []
    const seen = new Set()
    for (const address of authorities) {
      for (const entry of await this._fetchAuthorityHistory(address)) {
        if (seen.has(entry.txid)) continue
        seen.add(entry.txid)
        merged.push(entry)
      }
    }
    merged.sort((a, b) => (a.height - b.height) || a.txid.localeCompare(b.txid))
    const history = merged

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

      // Per-pass caches for the council approval lookup: the council address
      // history and the fetched TX details are shared across the pass, and an
      // Approval Transaction lookup is cached per announcement txid.
      const authCaches = {
        approvals: new Map(),
        txDetails: new Map(detailsByTxid),
        councilHistory: null
      }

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

        const auth = await this._isAuthorised(details, parentCache, {
          txid: candidate.txid,
          height: candidate.height,
          caches: authCaches
        })

        if (!auth.accepted) {
          // Failure lines keep the existing fail-closed shape. The interim-tier
          // wording is unchanged (byte-identical) so existing operational
          // greps keep working.
          if (tier === 'council') {
            tierCounters.skippedByTier.council++
            console.error(`PoolRegistry: TX ${candidate.txid} is a PSP1 announcement but was not authorised by the council address ${this.councilAddress}. Rejecting.`)
          } else if (tier === 'both') {
            tierCounters.skippedByTier.interim++
            tierCounters.skippedByTier.council++
            console.error(`PoolRegistry: TX ${candidate.txid} is a PSP1 announcement but its first input is not the configured controller ${controllerLabel} and no valid council approval was found. Rejecting.`)
          } else {
            tierCounters.skippedByTier.interim++
            console.error(`PoolRegistry: TX ${candidate.txid} is a PSP1 announcement but its first input is not the configured controller ${controllerLabel}. Rejecting.`)
          }
          continue
        }

        records.push({
          txid: candidate.txid,
          height: candidate.height,
          decoded,
          prev: decoded.prevRegistryTxid.toLowerCase(),
          // Which rule authorised this announcement: the sync-log marker and
          // the per-tier counters both read from here.
          authTier: auth.tier,
          approvalTxid: auth.approvalTxid || null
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
        // Audit trail: which rule authorised the announcement, and the address
        // that rule compares against (only one of the two is ever set).
        controllerAddress: child.authTier === 'interim' ? controller : null,
        councilAddress: child.authTier === 'council' ? this.councilAddress : null,
        authTier: child.authTier,
        approvalTxid: child.approvalTxid || null,
        height: child.height,
        isSeed: false,
        createdAt: new Date()
      }

      await this.Model.findOneAndUpdate(
        { registryTxid: doc.registryTxid },
        doc,
        { upsert: true, new: true, setDefaultsOnInsert: true }
      )

      // One-line acceptance marker with the tier that authorised this
      // announcement (interim | council). The per-tier counters below make the
      // transition-window audit unambiguous even under tier=both.
      console.log(`PoolRegistry: accepted PSP1 announcement ${child.txid} at height ${child.height} (epoch validFromHeight ${child.decoded.validFromHeight}); authorisation tier: ${child.authTier}${child.approvalTxid ? ` (approval TX ${child.approvalTxid})` : ''}.`)
      if (child.authTier === 'interim' || child.authTier === 'council') {
        tierCounters.acceptedByTier[child.authTier]++
      }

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
      tier,
      acceptedByTier: tierCounters.acceptedByTier,
      skippedByTier: tierCounters.skippedByTier,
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
