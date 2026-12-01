/*
  Pool registry adapter (PS010 infra-changes deliverable #4).

  The pin-service is statically configured in Phase 1. This adapter adds the
  opt-in registry tier: it mirrors PSP1 announcements from an interim
  controller address into Mongo, keeps their chain links, and resolves the
  epoch that was active at a claim's block height.

  This module never signs or broadcasts a transaction. It only reads the wallet
  address history the service already uses (`getTransactions` / `getTxData` on
  minimal-slp-wallet) and writes Mongo documents.

  Auth is the interim bootstrap tier from PS010 §4.2: the first input's prevout
  address must canonicalize to POOL_REGISTRY_CONTROLLER. The long-term council
  (PS009 v2) check is deliberately not implemented here; it has a single marked
  hook below so it can replace the interim check without moving the chain code.
*/

// Shared PS010 registry codec. Decode is imported, never reimplemented.
import {
  decodeAnnouncement,
  isPsP1,
  ZERO_TXID
} from 'psffpp-payments/lib/pool-registry/index.js'

// Local libraries
import config from '../../config/index.js'
import PoolRegistryModel from './localdb/models/pool-registry.js'
import { normalizeAddress } from '../use-cases/bch-payment.js'

const TX_BATCH_SIZE = 20

function isSafeNonNegativeInteger (value) {
  return Number.isSafeInteger(value) && value >= 0
}

// Normalize the shapes minimal-slp-wallet returns for address history.
function historyEntries (data) {
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.transactions) ? data.transactions : [])

  return list
    .map(entry => ({
      txid: String(entry.txid || entry.tx_hash || entry.hash || '').toLowerCase(),
      height: Number(entry.height)
    }))
    .filter(entry => /^[0-9a-f]{64}$/.test(entry.txid) && Number.isFinite(entry.height))
}

function txScriptHex (txDetails) {
  const out = txDetails && Array.isArray(txDetails.vout) ? txDetails.vout[0] : null
  if (!out) return null

  if (out.scriptPubKey && typeof out.scriptPubKey.hex === 'string') return out.scriptPubKey.hex
  if (typeof out.scriptPubKey === 'string') return out.scriptPubKey
  if (typeof out.script === 'string') return out.script
  return null
}

function firstInputAddress (txDetails) {
  const vin = txDetails && Array.isArray(txDetails.vin) ? txDetails.vin[0] : null
  if (!vin) return null

  if (typeof vin.address === 'string') return vin.address
  if (typeof vin.cashAddress === 'string') return vin.cashAddress
  if (vin.scriptSig && typeof vin.scriptSig.address === 'string') return vin.scriptSig.address
  if (vin.scriptSig && Array.isArray(vin.scriptSig.addresses)) return vin.scriptSig.addresses[0]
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
    height: doc.height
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
    this.syncMs = isSafeNonNegativeInteger(this.config.poolRegistrySyncMs)
      ? this.config.poolRegistrySyncMs
      : 300000
    this.historyFrom = isSafeNonNegativeInteger(this.config.poolRegistryHistoryFrom)
      ? this.config.poolRegistryHistoryFrom
      : 0

    this.lastSyncAt = 0
    this.syncPromise = null
    this.timer = null
    this.normalizedController = null

    if (this.enabled) {
      // Config already validates this at startup. Keep the guard here too so a
      // programmatic config cannot silently enable an unusable controller.
      this.normalizedController = normalizeAddress(this.config.poolRegistryController)
    }

    // Bind subfunctions
    this.syncFromAuthority = this.syncFromAuthority.bind(this)
    this.ensureFresh = this.ensureFresh.bind(this)
    this.getEpochAtHeight = this.getEpochAtHeight.bind(this)
    this.getCurrentEpoch = this.getCurrentEpoch.bind(this)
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

  // Return the authority address history, newest-first as the wallet reports
  // it, filtered to the configured block-height floor.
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
      .sort((a, b) => a.height - b.height)
  }

  // Fetch verbose TX data in the wallet's documented 20-txid batches.
  async _fetchTxData (txids) {
    const wallet = this._walletStack()
    const out = []

    for (let i = 0; i < txids.length; i += TX_BATCH_SIZE) {
      const batch = txids.slice(i, i + TX_BATCH_SIZE)
      const data = await wallet.getTxData(batch)
      const list = Array.isArray(data) ? data : (data && Array.isArray(data.txData) ? data.txData : [])
      out.push(...list)
    }

    return out
  }

  async _loadEpochs () {
    const docs = await this.Model.find({}).sort({ validFromHeight: 1 })
    return (docs || []).map(epochFromDoc)
  }

  // Insert the synthetic bootstrap epoch, but only when Mongo has no epochs.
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
  // instead of rounding a height or a rate.
  _validateRecord (decoded) {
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
    normalizeAddress(decoded.poolCashAddr)
    if (typeof decoded.prevRegistryTxid !== 'string' || !/^[0-9a-f]{64}$/.test(decoded.prevRegistryTxid)) {
      throw new Error(`prevRegistryTxid is not a 32-byte hex txid: ${String(decoded.prevRegistryTxid)}`)
    }
  }

  // Interim PS010 §4.2 auth: only the first input's prevout address, compared
  // by locking payload, may authorise an announcement. "Controller somewhere
  // later in the vin list" is not accepted.
  //
  // TODO(PS009 v2): replace this with council PS009 v2 approval verification
  // (`ps009v2.validateApproval` + `validateRegistryChain`). The approved datum
  // is the announcement record; no IPFS lookup belongs here. Keep this method
  // as the single auth hook so chain handling does not change.
  _isAuthorised (txDetails) {
    const address = firstInputAddress(txDetails)
    if (!address) return false

    try {
      return normalizeAddress(address) === this.normalizedController
    } catch (err) {
      return false
    }
  }

  // Refresh the registry if the last successful sync is older than the
  // configured interval. Called on boot, on the refresh timer, and before BCH
  // validation.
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

    if (candidates.length === 0) {
      this.lastSyncAt = Date.now()
      return { enabled: true, accepted: 0, scanned: history.length, epochs }
    }

    const txDetails = await this._fetchTxData(candidates.map(entry => entry.txid))
    const detailsByTxid = new Map()
    for (const details of txDetails) {
      if (details && details.txid) detailsByTxid.set(String(details.txid).toLowerCase(), details)
    }

    let accepted = 0
    let previousTip = tip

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
        this._validateRecord(decoded)
      } catch (err) {
        console.error(`PoolRegistry: invalid PSP1 record in TX ${candidate.txid}: ${err.message}. Skipping.`)
        continue
      }

      if (!this._isAuthorised(details)) {
        console.error(`PoolRegistry: TX ${candidate.txid} is a PSP1 announcement but its first input is not the configured controller ${controller}. Rejecting.`)
        continue
      }

      const expectedPrev = tip ? tip.registryTxid : ZERO_TXID
      if (decoded.prevRegistryTxid !== expectedPrev) {
        const forkedTip = tip && previousTip && tip.registryTxid !== previousTip.registryTxid &&
          decoded.prevRegistryTxid === previousTip.registryTxid

        if (forkedTip) {
          console.error(`PoolRegistry: forked tip at ${tip.registryTxid}. TX ${candidate.txid} is a second child of ${previousTip.registryTxid}. Rejecting.`)
        } else {
          console.error(`PoolRegistry: chain gap or unknown parent for TX ${candidate.txid}: prevRegistryTxid ${decoded.prevRegistryTxid}, expected ${expectedPrev}. Rejecting.`)
        }
        continue
      }

      if (tip && decoded.validFromHeight <= tip.validFromHeight) {
        console.error(`PoolRegistry: TX ${candidate.txid} is not monotonic (validFromHeight ${decoded.validFromHeight} <= tip ${tip.validFromHeight}). Rejecting.`)
        continue
      }

      const doc = {
        registryTxid: candidate.txid,
        poolAddress: decoded.poolCashAddr,
        validFromHeight: decoded.validFromHeight,
        satsPerMb: decoded.satsPerMb,
        prevRegistryTxid: decoded.prevRegistryTxid,
        controllerAddress: controller,
        height: candidate.height,
        isSeed: false,
        createdAt: new Date()
      }

      await this.Model.findOneAndUpdate(
        { registryTxid: doc.registryTxid },
        doc,
        { upsert: true, new: true, setDefaultsOnInsert: true }
      )

      // The first accepted on-chain announcement supersedes the bootstrap seed.
      if (seedPresent) {
        await this.Model.deleteMany({ registryTxid: 'seed' })
        epochs = epochs.filter(epoch => epoch.registryTxid !== 'seed')
        seedPresent = false
      }

      epochs.push(epochFromDoc(doc))
      previousTip = tip
      tip = doc
      accepted++
    }

    this.lastSyncAt = Date.now()

    return {
      enabled: true,
      accepted,
      scanned: history.length,
      epochs
    }
  }

  // Resolve the latest epoch whose validFromHeight is <= the claim height.
  // The epoch interval is [H_i, H_{i+1}); the latest epoch is unbounded.
  async getEpochAtHeight (height) {
    if (!this.enabled) return null
    if (!isSafeNonNegativeInteger(height)) return null

    const doc = await this.Model.findOne({
      validFromHeight: { $lte: height }
    }).sort({ validFromHeight: -1 })

    return epochFromDoc(doc)
  }

  async getCurrentEpoch () {
    if (!this.enabled) return null

    const doc = await this.Model.findOne({}).sort({ validFromHeight: -1 })
    return epochFromDoc(doc)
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
