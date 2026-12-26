/*
  Use cases library for working with the IPFS node.

  OLD will be deleted:
  Dev Note about 'Pin Tracker':
  - The pin tracker tracks Pin Claims that have been validated.
  - All Pin Claims in the database are added to the tracker in the first
    iteration of the Timer Controller.
  - If they are valid in the database or get validated by the Timer Controller,
    they are removed from the tracker.
  - If they fail to download, they are added to the tracker.

  Dev Note about 'Pin Tracker':
  - The pin tracker tracks Pin Claims that still need to be downloaded, validated, and pinned.
  - If Pin Claims are reviewed at each iteration of the Timer Controller.
  - If a Pin Claim is already pinned, it is skipped and not added to the pin tracker.
  - ... ?
*/

// Global npm libraries
import Wallet from 'minimal-slp-wallet'
import { CID } from 'multiformats'
import RetryQueue from '@chris.troutner/retry-queue'
import Stream, { Duplex } from 'stream'
import fs from 'fs'
import { createHash } from 'crypto'
import * as dagPb from '@ipld/dag-pb'
// Local libraries
import PinEntity from '../entities/pin.js'
import { derivePinStatus } from '../entities/pin-status.js'
import config from '../../config/index.js'
import LocalPinsEntity from '../entities/local-pins.js'
import { MIN_PAYMENT_SATS } from './required-sats.js'
import { sumSatsToPayout, validatePayment, normalizeMainnetAddress } from './bch-payment.js'

// Lighthouse mirror defaults. Every pinned file is a plain (unwrapped) single
// file, so the query string asks for a plain CIDv1 / raw-leaves import with no
// wrapping directory. That is the mode Lighthouse reports the same CID we
// issued: adding `wrap-with-directory=true` would make Lighthouse return a
// directory CID (bafybei...) that can never equal our stored file CID
// (bafkrei...), so the CID guard below would always fail.
const LIGHTHOUSE_DEFAULT_UPLOAD_URL = 'https://upload.lighthouse.storage'
const LIGHTHOUSE_DEFAULT_GATEWAY = 'https://gateway.lighthouse.storage/ipfs/'
const LIGHTHOUSE_DEFAULT_VERIFY_ATTEMPTS = 3
const LIGHTHOUSE_DEFAULT_VERIFY_DELAY_MS = 2000
const LIGHTHOUSE_DEFAULT_MIRROR_RETRY_BASE_DELAY_MS = 60000 * 5
const LIGHTHOUSE_DEFAULT_MIRROR_RETRY_MAX_DELAY_MS = 60000 * 60 * 24
const LIGHTHOUSE_ADD_QUERY = 'cid-version=1&raw-leaves=true&pin=true'

// hasBlock possession proof (docs/requirements-pin-integrity-scoring.md §3 T3).
// A canary file is 1-2 blocks, so the cap never bites in practice; it exists so
// a public RPC cannot be used to hash an arbitrarily large DAG.
const HAS_BLOCK_MAX_BLOCKS = 1024
// The nonce is hashed as UTF-8 bytes. Bounding its length bounds the work a
// caller can request per block and keeps the challenge small on the wire.
const HAS_BLOCK_MAX_NONCE_LENGTH = 256

// Collation for payment-txid lookups. It must match the collation of the
// case-insensitive unique index on `proofOfBurnTxid` created by
// scripts/dedupe-proof-of-burn.js (`proofOfBurnTxid_unique_ci`): MongoDB only
// uses a collation index for a query that carries the same collation, so
// without it the lookup degrades to a collection scan. `strength: 2` ignores
// case but not diacritics, mirroring F9's case-insensitive txid comparison.
export const TXID_COLLATION = Object.freeze({ locale: 'en', strength: 2 })

function trimTrailingSlash (url) {
  return String(url).replace(/\/+$/, '')
}

function ensureTrailingSlash (url) {
  const value = String(url)
  return value.endsWith('/') ? value : `${value}/`
}

// Parse one line of the newline-delimited /api/v0/add response. `undefined`
// marks a blank or malformed line to skip.
function parseAddLine (line) {
  if (!line.trim()) return undefined
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

// The CID of one add-response entry, under either field name.
function entryCid (entry) {
  return entry.Hash ?? entry.cid ?? null
}

// The wrapping directory is the add-response entry with no name.
function isWrappingDirectory (entry) {
  return entry.Name === '' || entry.path === ''
}

// IPFS's /api/v0/add returns newline-delimited JSON, one line per added item.
// The mirror requests an unwrapped single-file add (one named entry), but the
// parser stays defensive: if a response does carry a wrapping directory, that
// is the entry with no name. Otherwise fall back to the last named entry.
function parseAddedCid (text) {
  let fallback = null
  for (const line of String(text).split('\n')) {
    const entry = parseAddLine(line)
    if (entry === undefined) continue
    const cid = entryCid(entry)
    if (!cid) continue
    if (isWrappingDirectory(entry)) return cid
    fallback = cid
  }
  return fallback
}

class IpfsUseCases {
  constructor (localConfig = {}) {
    // console.log('User localConfig: ', localConfig)
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of adapters must be passed in when instantiating IPFS Use Cases library.'
      )
    }

    // Encapsulate dependencies

    // console.log('use-cases/ipfs.js config: ', config)

    // Switch between web 2 and web 3 interface.
    if (config.walletInterface === 'web2') {
      console.log('use-cases/ipfs.js initializing minimal-slp-wallet web2 interface. apiServer: ', config.apiServer)
      this.wallet = new Wallet(undefined, {
        interface: 'rest-api',
        restURL: config.apiServer
      })
    } else {
      this.wallet = new Wallet(undefined, {
        interface: 'consumer-api',
        restURL: 'https://free-bch.fullstack.cash'
      })
    }
    this.fs = fs
    this.bchjs = this.wallet.bchjs
    // Bound so tests can stub the HTTP layer. Lighthouse mirroring uses the
    // global fetch available in Node >= 18; no extra runtime dependency.
    this.fetch = globalThis.fetch.bind(globalThis)
    this.retryQueue = new RetryQueue({
      concurrency: config.pinRetryDownloadConcurrency || 10,
      // Note: RetryQueue ignores attempts: 0 (falsy); forced to 0 below.
      attempts: 0,
      timeout: 60000 * 5 // Note: Timeout feature does not work is v1.0.10
    })
    // Force p-retry off — timer-level retries already handle persistence.
    this.retryQueue.attempts = 0
    this.pinEntity = new PinEntity()
    this.localPinsEntity = new LocalPinsEntity()
    this.CID = CID
    this.config = config

    // Bind 'this' object to all subfunctions
    this.processPinClaim = this.processPinClaim.bind(this)
    this.pinCid = this.pinCid.bind(this)
    this.pinCidForTimerController = this.pinCidForTimerController.bind(this)
    this._pinOnNode = this._pinOnNode.bind(this)
    this._provideCid = this._provideCid.bind(this)
    this._tryToGetCid = this._tryToGetCid.bind(this)
    this._recordDownloadFailure = this._recordDownloadFailure.bind(this)
    this.validateSizeAndPayment = this.validateSizeAndPayment.bind(this)
    this._validationInput = this._validationInput.bind(this)
    this._claimHeight = this._claimHeight.bind(this)
    this._claimIsConfirmed = this._claimIsConfirmed.bind(this)
    this._findPoolPayment = this._findPoolPayment.bind(this)
    this._blockHeightFromHash = this._blockHeightFromHash.bind(this)
    this.getPaymentAddress = this.getPaymentAddress.bind(this)
    this.getPoolRegistry = this.getPoolRegistry.bind(this)
    this._getCid = this._getCid.bind(this)
    this._getCidWithTimeout = this._getCidWithTimeout.bind(this)
    this.trackPin = this.trackPin.bind(this)
    this.pinIsBeingTracked = this.pinIsBeingTracked.bind(this)
    this.removePinFromTracker = this.removePinFromTracker.bind(this)
    this.getPinStatus = this.getPinStatus.bind(this)
    this.getPinByPayment = this.getPinByPayment.bind(this)
    this.getPinByClaim = this.getPinByClaim.bind(this)
    this.hasBlock = this.hasBlock.bind(this)
    this._walkBlockBytes = this._walkBlockBytes.bind(this)
    this.downloadFile = this.downloadFile.bind(this)
    this.downloadCid = this.downloadCid.bind(this)
    this.getPinClaims = this.getPinClaims.bind(this)
    this.getUnprocessedPins = this.getUnprocessedPins.bind(this)
    this.pinLocalFile = this.pinLocalFile.bind(this)
    this._mirrorToLighthouse = this._mirrorToLighthouse.bind(this)
    this.retryMirrorForPin = this.retryMirrorForPin.bind(this)
    this._lighthouseUpload = this._lighthouseUpload.bind(this)
    this._lighthouseFetch = this._lighthouseFetch.bind(this)
    this._lighthouseVerify = this._lighthouseVerify.bind(this)
    this._lighthouseVerifyOnce = this._lighthouseVerifyOnce.bind(this)
    this._lighthouseGatewayUrl = this._lighthouseGatewayUrl.bind(this)
    this._lighthouseCacheBustUrl = this._lighthouseCacheBustUrl.bind(this)
    this._parseAddedCid = this._parseAddedCid.bind(this)
    this._lighthouseResponseCid = this._lighthouseResponseCid.bind(this)
    this._sleep = this._sleep.bind(this)
    this._errMessage = this._errMessage.bind(this)

    // State
    this.pinTracker = {} // track promises for pinning content
    this.pinTrackerCnt = 0 // See Dev Note at top of file.
    this.pinSuccess = 0
    // this.promiseQueueSize = 0

    // Memoised blockhash -> height lookups for claim TXs that only carry a
    // blockhash. Block heights never change, so successful lookups are kept.
    this._blockHeightCache = new Map()
  }

  // Is the opt-in pool registry the source of truth for payment details?
  // The adapter's `enabled` flag is the single source of truth. Deriving this
  // independently from config is how the two paths drift apart.
  _registryEnabled () {
    const registry = this.adapters && this.adapters.poolRegistry
    // When the adapter exists, its `enabled` flag wins even if config and the
    // adapter disagree. The config fallback only covers a missing adapter: in
    // that case the claim must still fail closed rather than silently using the
    // static Phase-1 path.
    if (registry && typeof registry.enabled === 'boolean') return registry.enabled
    // Either the interim controller env OR the PS009 v2 council env pair can
    // enable the registry (poolRegistryEnabled); a controller-only check would
    // silently fall back to the static Phase-1 path on a council-only config.
    return !!(this.config.poolRegistryEnabled || this.config.poolRegistryController)
  }

  // Resolve an immutable blockhash to a height through the wallet's block-header
  // API. Used only when the TX response carries no height/blockheight (real
  // captured claim responses often carry only blockhash + confirmations).
  async _blockHeightFromHash (blockhash) {
    if (typeof blockhash !== 'string' || !/^[0-9a-f]{64}$/i.test(blockhash)) {
      throw new Error(`invalid blockhash: ${String(blockhash)}`)
    }

    const key = blockhash.toLowerCase()
    if (this._blockHeightCache.has(key)) return this._blockHeightCache.get(key)

    const wallet = (this.wallet && this.wallet.bchWallet) || this.wallet
    const bchjs = wallet && (wallet.bchjs || (wallet.bchWallet && wallet.bchWallet.bchjs))
    const blockchain = bchjs && bchjs.Blockchain
    if (!blockchain || typeof blockchain.getBlockHeader !== 'function') {
      throw new Error('wallet does not expose bchjs.Blockchain.getBlockHeader()')
    }

    const response = await blockchain.getBlockHeader(blockhash)
    const header = Array.isArray(response) ? response[0] : response
    const height = Number(header && (header.height ?? header.blockheight))

    if (!Number.isSafeInteger(height) || height <= 0) {
      throw new Error(`block header for ${blockhash} has no usable height`)
    }

    this._blockHeightCache.set(key, height)
    return height
  }

  // The claim's confirmed block height, or null when the TX is unconfirmed.
  // bch-js reports `height` in some backends and `blockheight` in others; real
  // captured responses frequently carry only `blockhash` + `confirmations`.
  // A blockhash lookup failure throws a distinct F3 reason so callers fail
  // closed instead of treating the claim as merely unconfirmed.
  async _claimHeight (txDetails) {
    const height = Number(txDetails && (txDetails.height ?? txDetails.blockheight))
    if (Number.isSafeInteger(height) && height > 0) return height

    const blockhash = txDetails && (txDetails.blockhash || txDetails.blockHash)
    if (typeof blockhash !== 'string' || !/^[0-9a-f]{64}$/i.test(blockhash)) return null

    try {
      const registry = this.adapters && this.adapters.poolRegistry
      if (registry && typeof registry.getBlockHeight === 'function') {
        return await registry.getBlockHeight(blockhash)
      }
      return await this._blockHeightFromHash(blockhash)
    } catch (err) {
      const heightErr = new Error(`F3: Claim TX blockhash ${blockhash} could not be resolved to a block height (${err.message}). Rejecting pin claim (fail closed).`)
      heightErr.code = 'POOL_REGISTRY_HEIGHT_UNKNOWN'
      throw heightErr
    }
  }

  async _claimIsConfirmed (txDetails) {
    const confirmations = Number(txDetails && txDetails.confirmations)
    if (Number.isFinite(confirmations)) return confirmations > 0

    try {
      return (await this._claimHeight(txDetails)) !== null
    } catch (err) {
      // The distinct height-resolution reason is produced by the resolution
      // path below; do not collapse it into "not confirmed".
      return false
    }
  }

  // Identify a payment that pays any known registry pool address. Used only
  // when ACCEPT_BCH_POOL_PAYMENT=false: pool-tier claims are rejected with a
  // distinct reason while the rest of intake keeps Phase-1 static behaviour.
  async _findPoolPayment (paymentTxDetails) {
    const registry = this.adapters && this.adapters.poolRegistry
    if (!registry || typeof registry.list !== 'function') return null

    let epochs
    try {
      epochs = await registry.list()
    } catch (err) {
      console.error('Pool registry list failed while pool payments are disabled: ', err)
      return null
    }

    for (const epoch of epochs || []) {
      if (!epoch || typeof epoch.poolAddress !== 'string') continue
      try {
        const payment = sumSatsToPayout({ txDetails: paymentTxDetails, payoutAddress: epoch.poolAddress })
        if (payment.satsPaid > 0) return { epoch, satsPaid: payment.satsPaid }
      } catch (err) {
        // An unusable stored pool address cannot match a payment output.
        continue
      }
    }

    return null
  }

  // Resolve the registry epoch active at the claim's confirmed height. The
  // registry is refreshed first (late-sync / historical claims). Returns
  // { epoch } on success or { error } with a stable reason code.
  async _resolveRegistryEpoch (claimTxDetails) {
    const registry = this.adapters.poolRegistry

    if (!registry ||
      typeof registry.ensureFresh !== 'function' ||
      typeof registry.getEpochAtHeight !== 'function') {
      return {
        error: 'F7: POOL_REGISTRY_CONTROLLER is configured but the pool registry adapter is unavailable. Rejecting pin claim (fail closed).'
      }
    }

    try {
      // Never force a refresh on the validation path: a transient sync failure
      // must not disturb an otherwise usable snapshot. A separate staleness
      // clock below bounds how long the last good snapshot may be trusted.
      await registry.ensureFresh({ force: false })
    } catch (err) {
      console.error('Pool registry refresh failed: ', err)
      return {
        error: `F4: Pool registry could not be refreshed (${err.message}). Rejecting pin claim (fail closed).`
      }
    }

    // F10: fail closed when the last successful sync is older than the bounded
    // staleness window. A failed sync attempt does not extend this clock.
    const freshness = typeof registry.getFreshness === 'function'
      ? registry.getFreshness()
      : {
          lastSyncAt: registry.lastSyncAt,
          maxStalenessMs: registry.maxStalenessMs || this.config.poolRegistryMaxStalenessMs,
          stale: !registry.lastSyncAt ||
            (Date.now() - registry.lastSyncAt) > (registry.maxStalenessMs || this.config.poolRegistryMaxStalenessMs)
        }
    if (freshness.stale) {
      const last = freshness.lastSyncAt ? new Date(freshness.lastSyncAt).toISOString() : 'never'
      return {
        error: `F10: Pool registry data is stale: last successful sync ${last}, maximum staleness ${freshness.maxStalenessMs} ms. Rejecting pin claim (fail closed).`
      }
    }

    let height
    try {
      height = await this._claimHeight(claimTxDetails)
    } catch (err) {
      return { error: err.message }
    }
    if (height === null) {
      return {
        error: 'F3: Claim TX has no confirmed block height. Pool-registry BCH claims require a confirmed claim height.'
      }
    }

    let epoch
    try {
      epoch = await registry.getEpochAtHeight(height)
    } catch (err) {
      console.error('Pool registry epoch lookup failed: ', err)
      return {
        error: `F3: Pool registry epoch lookup failed at claim height ${height} (${err.message}). Rejecting pin claim (fail closed).`
      }
    }

    if (!epoch) {
      return {
        error: `F3: No pool-registry epoch is active at claim block height ${height}. Rejecting pin claim.`
      }
    }

    return { height, epoch }
  }

  // Return the BCH payment details a client needs to pay for a pin:
  // { address, satsPerMb } (PS010 §6, step 1).
  //
  // Without a registry this is the Phase-1 static config and there is no
  // validFromHeight / registryTxid. With a registry, the current epoch is the
  // source of truth. Both paths fail closed (HTTP 503) rather than guessing an
  // address or a rate.
  async getPaymentAddress () {
    if (this.config.acceptBchPayment === false) {
      const err = new Error('BCH payments are disabled (ACCEPT_BCH_PAYMENT=false).')
      err.status = 503
      throw err
    }

    if (this._registryEnabled()) {
      const registry = this.adapters.poolRegistry
      if (!registry || typeof registry.getCurrentEpoch !== 'function') {
        const err = new Error('POOL_REGISTRY_CONTROLLER is configured but the pool registry adapter is unavailable. Refusing to serve a payment address.')
        err.status = 503
        throw err
      }

      try {
        await registry.ensureFresh()
      } catch (err) {
        const syncErr = new Error(`Pool registry could not be refreshed (${err.message}). Refusing to serve a payment address.`)
        syncErr.status = 503
        throw syncErr
      }

      let epoch
      try {
        epoch = await registry.getCurrentEpoch()
      } catch (err) {
        const epochErr = new Error(`Could not resolve the pool-registry epoch active at the current chain tip (${err.message}). Refusing to serve a payment address.`)
        epochErr.status = 503
        throw epochErr
      }
      if (!epoch) {
        const err = new Error('The pool registry has no epoch yet. Refusing to serve a payment address.')
        err.status = 503
        throw err
      }

      if (typeof epoch.satsPerMb !== 'number' || !Number.isFinite(epoch.satsPerMb) || epoch.satsPerMb <= 0) {
        const err = new Error('The current pool-registry epoch has no usable satsPerMb. Refusing to serve a payment address.')
        err.status = 503
        throw err
      }

      try {
        // Mainnet only: a testnet/chipnet pool address must never be served as
        // the payment address (fail closed, 503).
        normalizeMainnetAddress(epoch.poolAddress)
      } catch (err) {
        const configErr = new Error(`The current pool-registry pool address is not usable (${err.message}). Refusing to serve a payment address.`)
        configErr.status = 503
        throw configErr
      }

      return {
        address: epoch.poolAddress,
        satsPerMb: epoch.satsPerMb,
        minPaymentSats: MIN_PAYMENT_SATS,
        pricingFormula: 'required = max(ceil(fileSizeBytes / 1000000 * satsPerMb), minPaymentSats)',
        validFromHeight: epoch.validFromHeight,
        registryTxid: epoch.registryTxid
      }
    }

    const address = this.config.payoutAddress
    const satsPerMb = this.config.satsPerMb

    if (!address || typeof address !== 'string') {
      const err = new Error('PAYOUT_ADDRESS is not configured. Refusing to serve a payment address.')
      err.status = 503
      throw err
    }
    if (typeof satsPerMb !== 'number' || !Number.isFinite(satsPerMb) || satsPerMb <= 0) {
      const err = new Error('SATS_PER_MB is not configured. Refusing to serve a payment address.')
      err.status = 503
      throw err
    }

    try {
      // Fail closed if the operator configured an address that cannot be used
      // for payment comparison. Mainnet only: PAYOUT_ADDRESS must be a
      // `bitcoincash:` address.
      normalizeMainnetAddress(address)
    } catch (err) {
      const configErr = new Error(`PAYOUT_ADDRESS is not a usable address (${err.message}). Refusing to serve a payment address.`)
      configErr.status = 503
      throw configErr
    }

    return {
      address,
      satsPerMb,
      minPaymentSats: MIN_PAYMENT_SATS,
      pricingFormula: 'required = max(ceil(fileSizeBytes / 1000000 * satsPerMb), minPaymentSats)'
    }
  }

  // Decode field 2 (the payment txid) from a claim's OP_RETURN, per PS010
  // §5.1: script prefix `6a04 00510000`, then a 32-byte push holding the raw
  // payment txid. This reuses the psf-slp-indexer mechanism: parse the script
  // to ASM and read field 2 as the third token. Returns the txid in lowercase
  // hex, or null when the claim cannot be decoded.
  _decodeClaimPaymentTxid (claimTxDetails) {
    const scriptHex = claimTxDetails?.vout?.[0]?.scriptPubKey?.hex
    if (!scriptHex || typeof scriptHex !== 'string') return null
    if (!/^6a0400510000/i.test(scriptHex)) return null

    let asm
    try {
      asm = this.bchjs.Script.toASM(Buffer.from(scriptHex, 'hex')).split(' ')
    } catch (err) {
      console.error(`Could not decode claim OP_RETURN (${scriptHex}): `, err)
      return null
    }

    // asm = [ 'OP_RETURN', '00510000', '<32-byte payment txid hex>', ... ]
    const field2 = asm[2]
    if (!field2 || !/^[0-9a-f]{64}$/i.test(field2)) return null

    return field2.toLowerCase()
  }

  // Ops endpoint: the full append-only registry, oldest epoch first. An
  // unconfigured registry is not an error; it simply has no epochs.
  async getPoolRegistry () {
    if (!this._registryEnabled()) return { success: true, epochs: [] }

    const registry = this.adapters.poolRegistry
    if (!registry || typeof registry.list !== 'function') {
      const err = new Error('POOL_REGISTRY_CONTROLLER is configured but the pool registry adapter is unavailable.')
      err.status = 503
      throw err
    }

    await registry.ensureFresh()
    const epochs = await registry.list()
    const status = typeof registry.getStatus === 'function'
      ? registry.getStatus()
      : {
          lastSyncAt: registry.lastSyncAt,
          lastSyncOk: registry.lastSyncOk,
          lastError: registry.lastError,
          maxStalenessMs: registry.maxStalenessMs
        }

    return {
      success: true,
      lastSyncAt: status.lastSyncAt,
      lastSyncOk: status.lastSyncOk,
      lastError: status.lastError,
      maxStalenessMs: status.maxStalenessMs,
      epochs
    }
  }

  // Process a new pin claim by adding it to the database.
  // This function is called by the REST API /ipfs/pin-claim controller.
  //
  // PS010 v2.0.0 (Phase 1): a claim is valid only if `proofOfBurnTxid` names a
  // BCH transaction that paid the configured payout address. The value is the
  // payment txid (field name retained for wire stability, PS010 §5.2); it does
  // not name a proof of burn. There is no token path (PS010 §8.2).
  async processPinClaim (inObj = {}) {
    try {
      console.log('processPinClaim() this.wallet.bchjs.restURL: ', this.wallet.bchjs.restURL)
      console.log('processPinClaim() this.wallet.ar.interface: ', this.wallet.ar.interface)

      const now = new Date()

      console.log(`processPinClaim() inObj at ${now.toLocaleString()}: `, inObj)
      // `proofOfBurnTxid` is the historical wire key for the payment txid
      // (PS010 §5.2). The key is frozen; only the local name is clearer.
      const { proofOfBurnTxid: paymentTxid, cid, claimTxid, filename, address } = inObj

      // Fail closed if the BCH payment path is not configured. There is no
      // fallback address and no fallback rate (PS010 §7.3 F1/F7).
      //
      // `registryEnabled` still controls the inspection endpoints; pool claims
      // additionally require ACCEPT_BCH_POOL_PAYMENT. When that flag is false,
      // validation deliberately falls back to the Phase-1 static config.
      const registryEnabled = this._registryEnabled()
      const poolClaimsEnabled = registryEnabled && this.config.acceptBchPoolPayment !== false
      const staticPayoutAddress = this.config.payoutAddress
      const staticSatsPerMb = this.config.satsPerMb

      if (this.config.acceptBchPayment === false) {
        return {
          success: false,
          details: 'BCH payments are disabled (ACCEPT_BCH_PAYMENT=false). Rejecting pin claim.'
        }
      }

      // The registry supplies the address and rate only when pool claims are
      // enabled. Without them, keep the exact Phase-1 static-config checks.
      if (!poolClaimsEnabled) {
        if (!staticPayoutAddress || typeof staticPayoutAddress !== 'string') {
          return {
            success: false,
            details: 'F7: PAYOUT_ADDRESS is not configured. Rejecting pin claim (fail closed).'
          }
        }
        if (typeof staticSatsPerMb !== 'number' || !Number.isFinite(staticSatsPerMb) || staticSatsPerMb <= 0) {
          return {
            success: false,
            details: 'F7: SATS_PER_MB is not configured. Rejecting pin claim (fail closed).'
          }
        }
      }

      // Cheap shape checks, before the propagation sleep: a malformed txid can
      // never be fetched, so there is no reason to wait three seconds for it.
      if (!paymentTxid || typeof paymentTxid !== 'string' || !/^[0-9a-f]{64}$/i.test(paymentTxid)) {
        throw new Error(`proofOfBurnTxid (the payment txid) must be a 64-character hex TXID string. Received: ${paymentTxid}`)
      }
      if (!claimTxid || typeof claimTxid !== 'string' || !/^[0-9a-f]{64}$/i.test(claimTxid)) {
        throw new Error(`claimTxid must be a 64-character hex TXID string. Received: ${claimTxid}`)
      }
      // A claim cannot name itself as its own payment.
      if (paymentTxid.toLowerCase() === claimTxid.toLowerCase()) {
        return {
          success: false,
          details: `P2: Payment TX and claim TX are the same transaction (${paymentTxid}). Rejecting pin claim.`
        }
      }

      // Wait a few seconds to ensure the TXs have syndicated and been processed
      // by the infrastructure.
      console.log('Waiting 3 seconds to let TXs get processed...')
      await this.wallet.bchjs.Util.sleep(3000)

      console.log(`Processing payment TX: ${paymentTxid}`)

      // Get TX details for the BCH payment TX. F4: a payment TX that cannot be
      // fetched is rejected, with a distinct reason.
      let paymentTxDetails
      try {
        const paymentTxs = await this.wallet.getTxData([paymentTxid])
        paymentTxDetails = Array.isArray(paymentTxs) ? paymentTxs[0] : paymentTxs
      } catch (err) {
        console.error(`F4: could not fetch payment TX ${paymentTxid}: `, err)
        paymentTxDetails = null
      }
      console.log('processPinClaim() paymentTxDetails: ', paymentTxDetails)

      if (!paymentTxDetails || !Array.isArray(paymentTxDetails.vout)) {
        // No usable TX data: treat it as unfetchable (F4) rather than guessing.
        return {
          success: false,
          details: `F4: Payment TX ${paymentTxid} could not be fetched from the blockchain.`
        }
      }

      // Get TX details for the pin claim.
      console.log('processPinClaim() claimTxid: ', claimTxid)
      let claimTxDetails = await this.wallet.getTxData([claimTxid])
      console.log('processPinClaim() claimTxDetails: ', claimTxDetails)
      claimTxDetails = Array.isArray(claimTxDetails) ? claimTxDetails[0] : claimTxDetails
      // console.log('claimTxDetails: ', claimTxDetails)

      // PS010 §5.1/§5.2: field 2 of the claim OP_RETURN names the payment TX.
      // Bind the presented payment txid to the claim, so a valid payment TX
      // cannot be spliced into somebody else's claim. Unparseable or
      // mismatched claims are soft rejections, never thrown errors.
      const claimPaymentTxid = this._decodeClaimPaymentTxid(claimTxDetails)
      if (!claimPaymentTxid) {
        return {
          success: false,
          details: `P2: Claim TX ${claimTxid} does not carry a parseable PS010 §5.1 claim OP_RETURN with a 32-byte field 2. Rejecting pin claim.`
        }
      }
      if (claimPaymentTxid !== paymentTxid.toLowerCase()) {
        return {
          success: false,
          details: `P2: Claim TX ${claimTxid} field 2 names payment TX ${claimPaymentTxid}, not the presented payment TX ${paymentTxid}. Rejecting pin claim.`
        }
      }

      // Registry tier: resolve the epoch that was active at the claim's
      // confirmed block height. Historical claims stay valid after rotation
      // because the epoch is chosen by height, not by the current config.
      // Pool payments are disabled: reject a payment to any registry pool
      // address with a distinct reason instead of silently treating it as a
      // wrong-address Phase-1 payment. Non-pool claims continue on the static
      // Phase-1 path below.
      if (registryEnabled && !poolClaimsEnabled) {
        const poolPayment = await this._findPoolPayment(paymentTxDetails)
        if (poolPayment) {
          return {
            success: false,
            details: `Pool-tier BCH payments are disabled (ACCEPT_BCH_POOL_PAYMENT=false). Payment TX ${paymentTxid} pays registry pool address ${poolPayment.epoch.poolAddress} (${poolPayment.satsPaid} sats). Rejecting pin claim.`
          }
        }
      }

      let payoutAddress = staticPayoutAddress
      let satsPerMb = staticSatsPerMb
      let paymentKind = 'bch-payment'
      let registryTxid
      let epochValidFromHeight
      let epochSatsPerMb
      let registryEpoch = null
      let claimHeight = null

      if (poolClaimsEnabled) {
        if (!(await this._claimIsConfirmed(claimTxDetails))) {
          return {
            success: false,
            details: `F3: Claim TX ${claimTxid} is not confirmed. Pool-registry BCH claims require a confirmed claim height. Rejecting pin claim.`
          }
        }

        const resolution = await this._resolveRegistryEpoch(claimTxDetails)
        if (resolution.error) {
          return { success: false, details: resolution.error }
        }

        registryEpoch = resolution.epoch
        claimHeight = resolution.height
        payoutAddress = registryEpoch.poolAddress
        satsPerMb = registryEpoch.satsPerMb
        paymentKind = 'bch-pool'
        registryTxid = registryEpoch.registryTxid
        epochValidFromHeight = registryEpoch.validFromHeight
        epochSatsPerMb = registryEpoch.satsPerMb

        if (!payoutAddress || typeof payoutAddress !== 'string' ||
          typeof satsPerMb !== 'number' || !Number.isFinite(satsPerMb) || satsPerMb <= 0) {
          return {
            success: false,
            details: `F7: Pool-registry epoch ${registryTxid} at claim height ${claimHeight} has no usable address or rate. Rejecting pin claim (fail closed).`
          }
        }
      }

      // Sum the satoshis paid to the payout address. Multiple outputs count;
      // change and other outputs never count (PS010 §7, step 2). Unconfirmed
      // payment TXs are accepted in Phase 1 (PS010 decision 9b); the registry
      // tier requires the claim to be confirmed, checked above.
      let payment
      try {
        payment = sumSatsToPayout({ txDetails: paymentTxDetails, payoutAddress })
      } catch (err) {
        console.error('F8: address canonicalization failure: ', err)
        return {
          success: false,
          details: `F8: Could not normalize the payout address or the payment TX outputs: ${err.message}`
        }
      }
      console.log('processPinClaim() payment: ', payment)

      // F2/F6: the presented TX must pay the validating address. If it pays
      // nothing to the payout address there is no point downloading the file.
      if (payment.satsPaid <= 0) {
        if (registryEpoch) {
          return {
            success: false,
            details: `F3: Payment TX ${paymentTxid} pays none of the pool address ${payoutAddress} (epoch ${registryTxid}, valid from height ${epochValidFromHeight}) active at claim block height ${claimHeight}. Rejecting pin claim.`
          }
        }
        return {
          success: false,
          details: `F2/F6: Payment TX ${paymentTxid} has no output paying the configured payout address (${payment.normalizedPayout}).`
        }
      }

      const dbModelInput = this.pinEntity.validate({
        // Frozen DB/wire keys: `proofOfBurnTxid` holds the payment txid and
        // `pobTxDetails` holds the payment TX data (PS010 §5.2/§7.5).
        proofOfBurnTxid: paymentTxid,
        cid,
        filename,
        claimTxid,
        pobTxDetails: paymentTxDetails,
        claimTxDetails,
        paymentKind,
        satsPaid: payment.satsPaid,
        payoutAddress,
        registryTxid,
        epochValidFromHeight,
        epochSatsPerMb,
        address
      })

      const Pins = this.adapters.localdb.Pins

      // F9: one payment txid may back only one pin claim. Without this check an
      // attacker can copy a public payment txid from a block explorer and use it
      // to claim a different CID for free, because the payment genuinely pays
      // the payout address and the claim OP_RETURN names that payment txid.
      //
      // A re-claim or renewal of the SAME CID with the same payment txid must
      // keep working, so only a different CID is rejected. BCH txids are
      // case-insensitive hex: the exact lookup mirrors the indexed query, and
      // the fallback case-insensitive lookup prevents re-casing a known
      // payment txid to dodge the check.
      let existingPaymentClaim = await Pins.findOne({ proofOfBurnTxid: paymentTxid })
      if (!existingPaymentClaim) {
        existingPaymentClaim = await Pins.findOne({
          proofOfBurnTxid: { $regex: `^${paymentTxid}$`, $options: 'i' }
        })
      }
      if (existingPaymentClaim) {
        const existingCid = existingPaymentClaim.cid
        // A record that holds this payment txid but no CID is malformed and
        // cannot be proven to be the same claim: fail closed.
        if (!existingCid || existingCid.toLowerCase() !== cid.toLowerCase()) {
          return {
            success: false,
            details: `F9: Payment TX ${paymentTxid} is already claimed by CID ${existingCid}. One payment txid may back only one pin claim.`
          }
        }
      }

      // PS010 C1: one claim txid may back only one pin row. A claim retry
      // re-submits the same on-chain claim txid, so without this guard a second
      // submission could mint a second row for the same claim: the F9 check
      // above only binds a payment txid to a CID, and the CID lookup below only
      // finds a row for the *same* CID. The determinism of this lookup comes
      // from the unique partial collation index on `claimTxid` installed by
      // scripts/dedupe-claim-txid.js (migration-only, never declared in the
      // schema), exactly like the F9 payment migration. A renewal mints a NEW
      // claim txid, so no row carries it yet and the renewal path is unaffected.
      //
      // BCH txids are case-insensitive hex: the exact lookup mirrors the
      // indexed query, and the fallback case-insensitive lookup prevents
      // re-casing a known claim txid to dodge the check (same as F9).
      let existingClaim = await Pins.findOne({ claimTxid })
      if (!existingClaim) {
        existingClaim = await Pins.findOne({
          claimTxid: { $regex: `^${claimTxid}$`, $options: 'i' }
        })
      }
      if (existingClaim) {
        const existingClaimCid = existingClaim.cid
        // The same claim replayed for the SAME CID is a retry: fall through so
        // the existing row is updated in place and never duplicated. A record
        // with no CID, or one that names a different CID, cannot be the same
        // claim: fail closed.
        if (!existingClaimCid || existingClaimCid.toLowerCase() !== cid.toLowerCase()) {
          return {
            success: false,
            details: `C1: Claim TX ${claimTxid} is already recorded against CID ${existingClaimCid}. One claim txid may back only one pin record.`
          }
        }
      }

      // Update dbModel if it exists and update renewal data if applicable.
      await this.handleRenewal(
        { ...inObj, satsPaid: payment.satsPaid, payoutAddress, paymentKind, registryTxid, epochValidFromHeight, epochSatsPerMb },
        claimTxDetails,
        paymentTxDetails
      )

      // Code below commented out because of the following corner cases:
      // - If CID was previously submitted with too small of a payment, the claim
      //   can be re-submitted with a proper payment.
      // - Same CID is re-submitted to renew the pinning for another year.
      // Check to see CID is not already in database.

      let dbModel = await Pins.findOne({ cid })
      if (dbModel) {
        console.log(`A database model for CID ${cid} already exists. Existing state:`)
        console.log(`validClaim: ${dbModel.validClaim}`)
        console.log(`dataPinned: ${dbModel.dataPinned}`)

        if (dbModel.validClaim && !dbModel.dataPinned) {
          console.log(`CID ${cid} already has valid pin claim and is awaiting download.`)
          return {
            success: true,
            details: 'CID already has valid pin claim and is awaiting download.'
          }
        } else if (dbModel.validClaim && dbModel.dataPinned) {
          console.log(`CID ${cid} already has valid pin claim. It has already been downloaded and pinned.`)
          return {
            success: true,
            details: 'CID already has valid pin claim. It has already been downloaded and pinned.'
          }
        }

        // The previous claim for this CID did not validate. Adopt the payment
        // just submitted, so the retry path validates the fresh payment.
        // Archive the superseded payment txid first, matching handleRenewal().
        // `pobTxids` keeps its historical name (PS010 §5.2).
        const priorPaymentTxid = dbModel.proofOfBurnTxid
        if (priorPaymentTxid && priorPaymentTxid !== paymentTxid) {
          if (!Array.isArray(dbModel.pobTxids)) dbModel.pobTxids = []
          if (!dbModel.pobTxids.includes(priorPaymentTxid)) dbModel.pobTxids.push(priorPaymentTxid)
        }
        dbModel.proofOfBurnTxid = paymentTxid
        dbModel.paymentKind = paymentKind
        dbModel.satsPaid = payment.satsPaid
        dbModel.payoutAddress = payoutAddress
        if (registryTxid) {
          dbModel.registryTxid = registryTxid
          if (epochValidFromHeight !== undefined && epochValidFromHeight !== null) {
            dbModel.epochValidFromHeight = epochValidFromHeight
          }
          if (epochSatsPerMb !== undefined && epochSatsPerMb !== null) {
            dbModel.epochSatsPerMb = epochSatsPerMb
          }
        } else {
          // Adopting a Phase-1 payment must not inherit stale registry facts
          // from an earlier registry-tier attempt.
          dbModel.registryTxid = undefined
          dbModel.epochValidFromHeight = undefined
          dbModel.epochSatsPerMb = undefined
        }
        await dbModel.save()
      } else {
        // Create the database model for this pin claim.
        try {
          dbModel = new Pins(dbModelInput)
          await dbModel.save()
          console.log('Pin Claim added to database.')
        } catch (err) {
          // Two retries of the same claim can race past the guard above. The
          // unique claimTxid index (installed by scripts/dedupe-claim-txid.js)
          // rejects the loser; answer it like the retry it is instead of
          // failing the request.
          if (err && (err.code === 11000 || err.code === 11001)) {
            const racedClaim = await Pins.findOne({ claimTxid })
            if (racedClaim && racedClaim.cid && racedClaim.cid.toLowerCase() === cid.toLowerCase()) {
              console.log(`Claim TX ${claimTxid} was already recorded by a concurrent retry.`)
              return {
                success: true,
                details: `Pinned new file with CID: ${cid}`
              }
            }
          }
          throw err
        }
      }

      // Do not await, so that the process is not blocked
      this.pinCid(dbModel)

      return {
        success: true,
        details: `Pinned new file with CID: ${cid}`
      }
    } catch (err) {
      console.error('Error in processPinClaim(): ', err)
      throw err
    }
  }

  // This function is used to handle the renewal of a pin claim.
  // If renewal is needed, then update the database model with the new txids, tx details, and address.
  //
  // Renewal is a new claim with a new payment reference (PS010 §8.4). The
  // bookkeeping stays TXID-keyed (the `proofOfBurnTxid` / `pobTxids` names are
  // retained but hold payment txids): a payment txid is not marked as globally
  // consumed (PS010 decision 9c).
  async handleRenewal (pinData = {}, claimTxDetails, paymentTxDetails) {
    // Legacy names: the third argument keeps its historical name but holds the
    // BCH payment TX (`pobTxDetails` is the frozen DB key).
    const pobTxDetails = paymentTxDetails
    try {
      const { cid, address } = pinData
      if (!cid || typeof cid !== 'string') {
        throw new Error('cid must be a string')
      }
      if (!address || typeof address !== 'string') {
        throw new Error('address must be a string')
      }

      const dbModel = await this.adapters.localdb.Pins.findOne({ cid })
      if (!dbModel) {
        console.log(`handleRenewal() dbModel not found for cid: ${cid}`)
        return false
      }

      console.log('handleRenewal() pinData: ', pinData)
      // Frozen wire/DB key `proofOfBurnTxid` holds the payment txid (PS010 §5.2).
      const incomingClaimTxid = pinData.claimTxid
      const incomingPaymentTxid = pinData.proofOfBurnTxid
      // Get existing txids from database model.
      const existingClaimTxid = dbModel.claimTxid
      const existingPaymentTxid = dbModel.proofOfBurnTxid
      // If the txids are the same, then no renewal needed.
      if (existingClaimTxid === incomingClaimTxid || existingPaymentTxid === incomingPaymentTxid) {
        console.log('The claim and payment txids are the same. No renewal needed.')
        return false
      }

      if (dbModel.claimTxids && dbModel.claimTxids.includes(incomingClaimTxid)) {
        console.log('The claim txid is already handled. No renewal needed.')
        return false
      }

      if (dbModel.pobTxids && dbModel.pobTxids.includes(incomingPaymentTxid)) {
        console.log('The payment txid is already handled. No renewal needed.')
        return false
      }

      // Update the txids array.
      dbModel.claimTxids.push(existingClaimTxid)
      dbModel.pobTxids.push(existingPaymentTxid)

      // Update the txids.
      dbModel.claimTxid = incomingClaimTxid
      dbModel.proofOfBurnTxid = incomingPaymentTxid

      // Update the tx details.
      dbModel.claimTxDetails = claimTxDetails
      dbModel.pobTxDetails = pobTxDetails

      // Update the address.
      dbModel.address = address

      // Update the BCH payment data recorded for this claim.
      dbModel.paymentKind = pinData.paymentKind || 'bch-payment'
      if (typeof pinData.satsPaid === 'number') dbModel.satsPaid = pinData.satsPaid
      if (pinData.payoutAddress) dbModel.payoutAddress = pinData.payoutAddress
      if (pinData.registryTxid) {
        dbModel.registryTxid = pinData.registryTxid
        if (pinData.epochValidFromHeight !== undefined && pinData.epochValidFromHeight !== null) {
          dbModel.epochValidFromHeight = pinData.epochValidFromHeight
        }
        if (pinData.epochSatsPerMb !== undefined && pinData.epochSatsPerMb !== null) {
          dbModel.epochSatsPerMb = pinData.epochSatsPerMb
        }
      } else if (dbModel.paymentKind === 'bch-payment') {
        // A Phase-1 renewal clears any stale registry provenance.
        dbModel.registryTxid = undefined
        dbModel.epochValidFromHeight = undefined
        dbModel.epochSatsPerMb = undefined
      }

      const result = await dbModel.save()
      console.log('handleRenewal() result: ', result)

      return true
    } catch (err) {
      console.error('Error in handleRenewal(): ', err)
      throw err
    }
  }

  // Given a pin claim model from the database, this function tries to pin
  // the CID with the IPFS node attached to this app.
  // This function is called by processPinClaim() on submit (fire-and-forget).
  async pinCid (pinData = {}) {
    try {
      // console.log('pinData: ', pinData)

      const { cid, satsPaid, filename, claimTxDetails } = pinData
      // console.log('pinCid() claimTxDetails: ', claimTxDetails)

      const cidClass = this.CID.parse(cid)

      // If the pin is already being tracked, then skip.
      // Dev Note: This code block needs to be above the download code, so that
      // multiple downloads do not stack up.
      if (this.pinIsBeingTracked(cid)) {
        console.log('This pin is already being tracked. Skipping.')
        return true
      }
      this.trackPin(cid)

      let now = new Date()
      console.log(`Validating pin claim for ${filename} with CID ${pinData.cid} at ${now.toLocaleString()}`)

      let fileSize
      try {
        // Download the file and return the size of the file.
        fileSize = await this.retryQueue.addToQueue(this._getCidWithTimeout, { cid: cidClass })
      } catch (err) {
        console.log(`Download of ${filename} (${cid}) failed: ${err.message}`)
        await this._recordDownloadFailure(pinData)
        return false
      }

      // If fileSize = undefined then download was unsuccessful.
      if (!fileSize && fileSize !== 0) {
        console.log(`Download of ${filename} (${cid}) failed. Recording failure for retry.`)
        await this._recordDownloadFailure(pinData)
        return false
      }

      // const file = await this.adapters.ipfs.ipfs.blockstore.get(cidClass)
      // console.log('pinCid() file: ', file)
      // fileSize = file.length
      console.log(`CID ${cid} is ${fileSize} bytes big.`)

      now = new Date()
      console.log(`Finished download of ${cid} at ${now.toISOString()}`)

      // Validate that the Pin Claim has appropriate payment, and is under max
      // size requirement. Pass the epoch facts persisted at intake: the retry
      // path must never re-resolve the registry or re-price an accepted claim.
      const verdict = { definitive: true }
      const isValid = await this.retryQueue.addToQueue(
        this.validateSizeAndPayment,
        this._validationInput(pinData, fileSize, satsPaid, claimTxDetails, verdict)
      )
      console.log('pinCid() isValid: ', isValid)

      this.removePinFromTracker(cid)

      if (isValid) {
        await this._pinOnNode(cid, cidClass)

        this.pinSuccess++
        console.log(`Pinned file ${cid}. ${this.pinSuccess} files successfully pinned.`)

        pinData.dataPinned = true
        pinData.validClaim = true
        pinData.fileSize = parseInt(fileSize)
        await pinData.save()

        // Optional mirror to Lighthouse. Best-effort: never fails the local pin.
        await this._mirrorToLighthouse(cid, fileSize, pinData)

        // DHT announce is an optimization. A failure here must not undo the record.
        await this._provideCid(cid, cidClass)
      } else {
        if (verdict.definitive === false) {
          // A registry/refresh/epoch/config problem is not a definitive payment
          // or size failure. Keep the paid claim for a later retry.
          console.log(`File ${cid} could not be definitively validated (non-payment failure). Keeping DB model for retry.`)
          return false
        }

        // If the file does meet the size requirements, then unpin it.
        console.log(`File ${cid} is bigger than max size of ${this.config.maxPinSize} bytes or did not include proper PoB. Unpinning file.`)

        // 9-24 CT: Commenting this out as I think it is causing the IPFS node
        // to hang and stop answering calls to download data.
        // Maybe try removing the 'await' call?
        //
        // Delete the file from the blockstore
        // await this.adapters.ipfs.ipfs.blockstore.delete(cidClass)

        try {
          // Remove pin from database, so that it does not keep getting downloaded
          // and pinning retried.
          const Pins = this.adapters.localdb.Pins
          const existingModel = await Pins.findOne({ cid })
          console.log('existingModel: ', existingModel)
          await existingModel.deleteOne()
          console.log(`Database model for ${cid} deleted.`)
        } catch (err) {
          console.error(`Could not delete DB model for CID ${cid}. Error: `, err)
        }

        return false
      }

      return true
    } catch (err) {
      console.error('Error in pinCid(): ', err)
      try {
        if (pinData.cid) this.removePinFromTracker(pinData.cid)
      } catch (trackerErr) { /* ignore */ }
      throw err
    }
  }

  async pinCidForTimerController (pinData = {}) {
    try {
      // If the pin is already being tracked, then skip.
      if (this.pinIsBeingTracked(pinData.cid)) {
        console.log(`CID ${pinData.cid} is already being tracked. Skipping timer enqueue.`)
        return true
      }

      // Returns a promise, but do not await. Fire-and-forget.
      this._tryToGetCid({ pinData })

      return true
    } catch (err) {
      console.error('Error in pinCidForTimerController(): ', err)
      throw err
    }
  }

  // Write the Helia pin by fully consuming pins.add(). Awaiting the call only
  // returns the async generator and does not persist the pin.
  async _pinOnNode (cid, cidClass) {
    try {
      for await (const chunk of this.adapters.ipfs.ipfs.pins.add(cidClass)) {
        // Helia writes the pin record when this generator is fully consumed.
        if (chunk == null) continue
      }
    } catch (err) {
      const message = err && err.message ? err.message : ''
      if (message.includes('Already pinned')) {
        console.log(`CID ${cid} already pinned.`)
        return
      }
      throw err
    }
  }

  // Announce the CID on the DHT. Failure is logged and ignored so it cannot
  // prevent the pin from being recorded.
  async _provideCid (cid, cidClass) {
    try {
      await this.adapters.ipfs.ipfs.routing.provide(cidClass)
    } catch (err) {
      const message = err && err.message ? err.message : err
      console.warn(`Could not provide CID ${cid} to the DHT: ${message}`)
    }
  }

  // Optional: mirror a successfully pinned CID to Lighthouse, a third-party
  // IPFS + Filecoin pinning service with its own public gateways.
  //
  // This node is typically behind a NAT and is not a public gateway, so a file
  // pinned only here is not reliably retrievable through public IPFS gateways.
  // Mirroring gives it a second, publicly reachable home.
  //
  // Disabled unless LIGHTHOUSE_API_KEY (config.lighthouseApiKey) is set: with no
  // key this returns null immediately, makes no HTTP call and changes nothing.
  //
  // The mirror uploads the bytes from the local blockstore to Lighthouse's
  // kubo-compatible /api/v0/add endpoint. PIN-CID is deliberately not used:
  // Lighthouse fetches the CID from the IPFS network, and this NAT'd node's
  // provide may not have propagated, so the fetch is unreliable. Uploading the
  // bytes as a plain single file (CIDv1, raw leaves, no wrapping directory)
  // reproduces the CID we issued. The returned CID is compared with ours, then
  // the copy is verified through the Lighthouse gateway at the bare CID URL
  // before success is recorded.
  //
  // This method never throws. A mirror failure is logged as a warning and
  // recorded on the pin model; it can not fail or roll back the local pin.
  //
  // Returns null when disabled, otherwise { status, lighthouseCid } where
  // status is 'uploaded' or 'error'. `options.bustCache` appends a cache-busting
  // query param to every gateway verification attempt (used by retries).
  async _mirrorToLighthouse (cid, fileSize, pinData = null, options = {}) {
    const apiKey = this.config.lighthouseApiKey
    // Feature is fully optional. No key set -> nothing happens.
    if (!apiKey) return null

    let result = { status: 'error' }
    const filename = pinData && pinData.filename ? pinData.filename : undefined

    try {
      const reportedCid = await this._lighthouseUpload(cid, filename, apiKey)
      // A different CID means Lighthouse imported different bytes: do not claim
      // success for a copy that does not match the pin claim.
      if (reportedCid && reportedCid !== cid) {
        throw new Error(`Lighthouse reported CID ${reportedCid}, expected ${cid}`)
      }

      await this._lighthouseVerify(cid, fileSize, options)
      result = { status: 'uploaded', lighthouseCid: cid }
      console.log(`Mirrored ${cid} to Lighthouse (${fileSize} bytes) and verified it via the gateway.`)
    } catch (err) {
      console.warn(`Could not mirror ${cid} to Lighthouse: ${this._errMessage(err)}`)
      result = { status: 'error' }
    }

    // Best-effort: record the mirror result and retry bookkeeping on the pin
    // model. A failure here must not affect the local pin either.
    if (pinData) {
      try {
        const nowMs = Date.now()
        pinData.lighthouseStatus = result.status
        pinData.lastMirrorAttempt = nowMs

        if (result.status === 'uploaded') {
          pinData.mirrorTries = 0
          pinData.nextMirrorRetryAt = 0
          if (result.lighthouseCid) pinData.lighthouseCid = result.lighthouseCid
        } else {
          const tries = (pinData.mirrorTries || 0) + 1
          const baseDelay = this.config.mirrorRetryBaseDelayMs || LIGHTHOUSE_DEFAULT_MIRROR_RETRY_BASE_DELAY_MS
          const maxDelay = this.config.mirrorRetryMaxDelayMs || LIGHTHOUSE_DEFAULT_MIRROR_RETRY_MAX_DELAY_MS
          // Cap the exponent so the exponential stays within numeric range.
          const exponent = Math.min(Math.max(tries - 1, 0), 30)
          const delayMs = Math.min(baseDelay * Math.pow(2, exponent), maxDelay)
          pinData.mirrorTries = tries
          pinData.nextMirrorRetryAt = nowMs + delayMs
        }

        if (typeof pinData.save === 'function') await pinData.save()
      } catch (err) {
        console.warn(`Could not record Lighthouse status for ${cid}: ${this._errMessage(err)}`)
      }
    }

    return result
  }

  // Retry a failed Lighthouse mirror for one pin model. This is called by the
  // Timer Controller's retryMirror(). Returns the mirror result object, or a
  // { status: 'skipped', reason } object when a guard prevents the attempt.
  // This method never throws.
  async retryMirrorForPin (pinData = {}) {
    try {
      if (!pinData || !pinData.cid) {
        return { status: 'skipped', reason: 'missing-cid' }
      }
      if (this.pinIsBeingTracked(pinData.cid)) {
        return { status: 'skipped', reason: 'in-flight' }
      }
      if (!this.config.lighthouseApiKey) {
        return { status: 'skipped', reason: 'no-api-key' }
      }
      if (pinData.dataPinned !== true || pinData.validClaim !== true) {
        return { status: 'skipped', reason: 'not-pinned' }
      }
      if (pinData.lighthouseStatus === 'uploaded') {
        return { status: 'skipped', reason: 'already-uploaded' }
      }

      const maxTries = Number.isFinite(this.config.mirrorRetryMaxTries)
        ? this.config.mirrorRetryMaxTries
        : 3
      if ((pinData.mirrorTries || 0) >= maxTries) {
        return { status: 'skipped', reason: 'exhausted' }
      }
      if ((pinData.nextMirrorRetryAt || 0) > Date.now()) {
        return { status: 'skipped', reason: 'not-due' }
      }

      return await this._mirrorToLighthouse(
        pinData.cid,
        pinData.fileSize,
        pinData,
        { bustCache: true }
      )
    } catch (err) {
      console.warn(`retryMirrorForPin failed for CID ${pinData && pinData.cid}: ${this._errMessage(err)}`)
      return { status: 'error' }
    }
  }

  // Upload bytes that are already in the local blockstore.
  //
  // Source: https://docs.lighthouse.storage/how-to/upload-data/file
  //   POST https://upload.lighthouse.storage/api/v0/add
  //     ?cid-version=1&raw-leaves=true&pin=true
  //   Authorization: Bearer <API key>
  //   multipart/form-data with a single 'file' field
  //   response: newline-delimited JSON, one entry per added item
  //
  // Uses the global fetch + FormData (Node >= 18) to avoid a new dependency.
  // Returns the CID carried by the response, if any.
  async _lighthouseUpload (cid, filename, apiKey) {
    const helia = this.adapters.ipfs.ipfs

    const chunks = []
    for await (const chunk of helia.fs.cat(cid)) {
      chunks.push(chunk)
    }
    if (!chunks.length) {
      throw new Error('no bytes found in the local blockstore')
    }
    const fileBuf = Buffer.concat(
      chunks.map(chunk => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    )

    const formData = new globalThis.FormData()
    const blob = new globalThis.Blob([fileBuf])
    formData.set('file', blob, filename || `${cid}.bin`)

    const uploadUrl = trimTrailingSlash(
      this.config.lighthouseUploadUrl || LIGHTHOUSE_DEFAULT_UPLOAD_URL
    )
    const body = await this._lighthouseFetch(
      `${uploadUrl}/api/v0/add?${LIGHTHOUSE_ADD_QUERY}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: formData
      },
      'upload'
    )

    return this._lighthouseResponseCid(body)
  }

  // POST to a Lighthouse endpoint, retrying once on a transient failure
  // (HTTP 429 or 5xx) after a short delay. Returns the response body as text
  // and throws on any other error, or once the retry is exhausted.
  async _lighthouseFetch (url, options, label) {
    const maxAttempts = 2
    let status = null
    let body = ''

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const response = await this.fetch(url, options)
      if (response.ok) {
        return await response.text()
      }

      status = response.status
      try {
        body = (await response.text()).slice(0, 200)
      } catch {
        body = ''
      }

      const transient = status === 429 || status >= 500
      if (transient && attempt < maxAttempts) {
        console.warn(`Lighthouse ${label} returned HTTP ${status}. Retrying once.`)
        await this._sleep(2000)
        continue
      }
      break
    }

    const err = new Error(
      `Lighthouse ${label} failed with HTTP ${status}${body ? `: ${body}` : ''}`
    )
    err.status = status
    throw err
  }

  // Confirm the gateway serves the file we just uploaded, retrying briefly
  // while the CDN propagates the new CID. Throws once all attempts fail.
  //
  // When options.bustCache is true, every attempt appends a cache-busting query
  // param so a stale negative-cached response cannot hide a healed copy. After
  // a busted-verify success, one bare-URL check is still made: if it fails, the
  // mirror is still a success (the busted 200 + byte-exact check is the
  // evidence) but a warning is logged because the CDN may still be stale.
  async _lighthouseVerify (cid, sizeBytes, options = {}) {
    const attempts = Number.isFinite(this.config.lighthouseVerifyAttempts)
      ? this.config.lighthouseVerifyAttempts
      : LIGHTHOUSE_DEFAULT_VERIFY_ATTEMPTS
    const delayMs = Number.isFinite(this.config.lighthouseVerifyDelayMs)
      ? this.config.lighthouseVerifyDelayMs
      : LIGHTHOUSE_DEFAULT_VERIFY_DELAY_MS
    const bustCache = !!(options && options.bustCache)
    const bareUrl = this._lighthouseGatewayUrl(cid)
    let reason = 'no response'

    for (let attempt = 1; attempt <= attempts; attempt++) {
      const url = bustCache ? this._lighthouseCacheBustUrl(bareUrl) : bareUrl
      reason = await this._lighthouseVerifyOnce(url, sizeBytes)
      if (reason === null) {
        if (!bustCache) return true

        // Busted 200 + byte-exact is already the evidence of a healed mirror.
        const bareReason = await this._lighthouseVerifyOnce(bareUrl, sizeBytes)
        if (bareReason !== null) {
          console.warn(`Lighthouse gateway verified ${cid} with a cache-buster, but the bare URL still returned ${bareReason}. The CDN may still serve a stale cached response at the bare URL.`)
        }
        return true
      }
      if (attempt < attempts) await this._sleep(delayMs)
    }

    throw new Error(`Lighthouse gateway could not retrieve ${cid}: ${reason}`)
  }

  // Append a cache-busting query param, preserving any existing query string.
  _lighthouseCacheBustUrl (url) {
    const separator = String(url).includes('?') ? '&' : '?'
    return `${url}${separator}nocache=${Date.now()}`
  }

  // Returns null when the file is retrievable, or a reason string when it is not.
  // Content-length is only compared when the gateway actually supplies it.
  async _lighthouseVerifyOnce (url, sizeBytes) {
    try {
      const response = await this.fetch(url, { method: 'HEAD' })
      if (!response.ok) return `HTTP ${response.status}`

      const header =
        response.headers && typeof response.headers.get === 'function'
          ? response.headers.get('content-length')
          : null
      if (
        header !== null &&
        header !== undefined &&
        header !== '' &&
        Number.isFinite(Number(sizeBytes)) &&
        Number(header) !== Number(sizeBytes)
      ) {
        return `content-length ${header}, expected ${sizeBytes}`
      }
      return null
    } catch (err) {
      return this._errMessage(err)
    }
  }

  // Build the gateway URL for a CID. The configured base already includes the
  // gateway path (default: https://gateway.lighthouse.storage/ipfs/).
  // Our pins are plain single files, and Lighthouse serves an unwrapped upload
  // at the bare `{base}{cid}` path only: appending `/<filename>` returns 404
  // for single-file CIDs, so the filename is deliberately not part of the URL.
  _lighthouseGatewayUrl (cid) {
    const base = ensureTrailingSlash(
      this.config.lighthouseGateway || LIGHTHOUSE_DEFAULT_GATEWAY
    )
    return `${base}${cid}`
  }

  // Parse a Lighthouse response body. Upload responses are newline-delimited
  // JSON; older API responses wrap a single JSON object in `data`. Accept both.
  _lighthouseResponseCid (body) {
    if (!body) return undefined
    if (typeof body === 'object') {
      const data = body.data && typeof body.data === 'object' ? body.data : body
      return data.Hash || data.cid || undefined
    }
    return this._parseAddedCid(body)
  }

  // Parse the newline-delimited /api/v0/add response.
  _parseAddedCid (text) {
    return parseAddedCid(text)
  }

  // Small promise-based delay, used only for the one-shot Lighthouse retry.
  async _sleep (ms) {
    await new Promise(resolve => setTimeout(resolve, ms))
  }

  // Concise error message for logs: no stack spam.
  _errMessage (err) {
    return err && err.message ? err.message : String(err)
  }

  // Record a failed download attempt: bump downloadTries, set lastDownloadAttempt
  // and nextRetryAt with exponential backoff so impossible CIDs age out of the hot path.
  async _recordDownloadFailure (pinData = {}) {
    try {
      const nowMs = Date.now()
      const tries = (pinData.downloadTries || 0) + 1
      const backoffBase = this.config.pinRetryBackoffBaseMs || (60000 * 10)

      pinData.downloadTries = tries
      pinData.lastDownloadAttempt = nowMs
      // Cap the exponent and the delay so nextRetryAt stays inside the Date range.
      // Uncapped 600000 * 2^(tries-1) overflows at try 35 and toISOString() throws
      // before save(), which freezes downloadTries at 34.
      const maxBackoffMs = 30 * 24 * 60 * 60 * 1000
      const exponent = Math.min(Math.max(tries - 1, 0), 20)
      const backoffMs = Math.min(backoffBase * Math.pow(2, exponent), maxBackoffMs)
      pinData.nextRetryAt = nowMs + backoffMs

      if (typeof pinData.save === 'function') {
        await pinData.save()
      }

      const nextRetryDate = new Date(pinData.nextRetryAt)
      const nextRetryLabel = Number.isFinite(nextRetryDate.getTime())
        ? nextRetryDate.toISOString()
        : String(pinData.nextRetryAt)
      console.log(`Recorded download failure for CID ${pinData.cid}: tries=${tries}, nextRetryAt=${nextRetryLabel}`)

      if (pinData.cid) {
        this.removePinFromTracker(pinData.cid)
      }

      return pinData
    } catch (err) {
      console.error('Error in _recordDownloadFailure(): ', err)
      try {
        if (pinData.cid) this.removePinFromTracker(pinData.cid)
      } catch (trackerErr) { /* ignore */ }
      throw err
    }
  }

  // This function is consumed by pinCidForTimerController(). It returns a
  // promise that resolves once the file is downloaded and passes validity
  // checks.
  // This is designed to be a fire-and-forget call by the Timer Controller.
  async _tryToGetCid (inObj = {}) {
    const { pinData } = inObj
    const { cid, satsPaid, filename, dataPinned, claimTxDetails } = pinData

    try {
      // Exit if the file is already pinned.
      if (dataPinned) return true

      // Skip if already in-flight (e.g. submit-time pinCid still running).
      if (this.pinIsBeingTracked(cid)) {
        console.log(`CID ${cid} is already being tracked. Skipping _tryToGetCid.`)
        return true
      }
      this.trackPin(cid)

      console.log(`Processing CID ${cid}. dataPinned: ${dataPinned}, downloadTries: ${pinData.downloadTries}`)

      const cidClass = this.CID.parse(cid)

      let fileSize
      try {
        fileSize = await this.retryQueue.addToQueue(this._getCidWithTimeout, { cid: cidClass })
      } catch (err) {
        console.log(`Download of ${filename} (${cid}) threw: ${err.message}`)
        await this._recordDownloadFailure(pinData)
        return false
      }

      console.log(`File size for ${cid}: `, fileSize)

      // If fileSize = undefined then download was unsuccessful.
      if (!fileSize && fileSize !== 0) {
        await this._recordDownloadFailure(pinData)
        return false
      }

      console.log(`CID ${cid} with filename ${filename} is ${fileSize} bytes big.`)

      const now = new Date()
      console.log(`Finished download of ${filename}, ${cid} at ${now.toISOString()}`)

      const verdict = { definitive: true }
      const isValid = await this.retryQueue.addToQueue(
        this.validateSizeAndPayment,
        this._validationInput(pinData, fileSize, satsPaid, claimTxDetails, verdict)
      )
      console.log('_tryToGetCid() isValid: ', isValid)

      if (isValid) {
        await this._pinOnNode(cid, cidClass)

        this.removePinFromTracker(cid)

        this.pinSuccess++
        console.log(`Pinned file ${cid}. ${this.pinSuccess} files successfully pinned.\n`)

        pinData.dataPinned = true
        pinData.validClaim = true
        pinData.fileSize = parseInt(fileSize)
        await pinData.save()

        // Optional mirror to Lighthouse. Best-effort: never fails the local pin.
        await this._mirrorToLighthouse(cid, fileSize, pinData)

        // DHT announce is an optimization. A failure here must not undo the record.
        await this._provideCid(cid, cidClass)
        return true
      } else {
        if (verdict.definitive === false) {
          // Never delete a paid claim because the registry was unavailable,
          // stale or mid-refresh, or because stored epoch facts were missing.
          console.log(`File ${cid} could not be definitively validated (non-payment failure). Keeping DB model for retry.`)
          this.removePinFromTracker(cid)
          return false
        }

        // If the file does not meet size/payment requirements, delete the DB model
        // so the timer does not keep retrying it.
        console.log(`File ${cid} is bigger than max size of ${this.config.maxPinSize} bytes or its BCH payment was insufficient. Removing DB model.`)

        this.removePinFromTracker(cid)

        try {
          const Pins = this.adapters.localdb.Pins
          const existingModel = await Pins.findOne({ cid })
          console.log('existingModel: ', existingModel)
          await existingModel.deleteOne()
          console.log(`Database model for ${cid} deleted.`)
        } catch (err) {
          console.error(`Could not delete DB model for CID ${cid}. Error: `, err)
        }

        return false
      }
    } catch (err) {
      console.error('Error in _tryToGetCid(): ', err)
      console.log('_tryToGetCid() inObj: ', inObj)

      // Unexpected errors: still count as a download failure so the CID ages out.
      try {
        if (pinData && !pinData.dataPinned) {
          await this._recordDownloadFailure(pinData)
        } else if (pinData && pinData.cid) {
          this.removePinFromTracker(pinData.cid)
        }
      } catch (recordErr) {
        console.error('Error recording failure after _tryToGetCid error: ', recordErr)
      }

      return false
    }
  }

  // Build the retry-time validation input from the epoch facts persisted at
  // intake. `verdict.definitive` lets the caller distinguish a real payment or
  // size rejection (delete the record) from a transient registry/config problem
  // (keep the paid claim for a later retry).
  _validationInput (pinData = {}, fileSize, satsPaid, claimTxDetails, verdict) {
    return {
      fileSize,
      satsPaid,
      claimTxDetails,
      paymentKind: pinData.paymentKind,
      registryTxid: pinData.registryTxid,
      epochValidFromHeight: pinData.epochValidFromHeight,
      epochSatsPerMb: pinData.epochSatsPerMb,
      payoutAddress: pinData.payoutAddress,
      verdict
    }
  }

  // This function returns true if the pin claim matches the following requirements:
  // - The file is less than the maximum file size set in the config.
  // - The BCH payment recorded on the claim (satsPaid) covers requiredSats()
  //   for the file size, within the 98% tolerance (PS010 §7).
  // Otherwise it returns false. The reason is logged with its PS010 F-code, and
  // any unexpected condition fails closed.
  //
  // Retry safety: this path NEVER re-resolves the registry. At intake the
  // resolved epoch's txid, validFromHeight, satsPerMb and payoutAddress are
  // persisted on the pin. A later registry sync failure, a backdated
  // announcement, or unsetting the controller cannot re-price or invalidate an
  // already-accepted claim.
  async validateSizeAndPayment (inObj = {}) {
    const { verdict } = inObj
    const markNonDefinitive = () => {
      if (verdict) verdict.definitive = false
    }

    try {
      const {
        fileSize,
        satsPaid,
        paymentKind,
        registryTxid,
        epochSatsPerMb,
        payoutAddress: storedPayoutAddress
      } = inObj

      // Return false if the file is larger than the configured max size. This
      // is a definitive size failure.
      const fileSizeIsValid = fileSize < this.config.maxPinSize
      if (!fileSizeIsValid) {
        console.error(`Pin claim rejected: file size ${fileSize} is not below maxPinSize ${this.config.maxPinSize}.`)
        return false
      }

      const isRegistryRecord = paymentKind === 'bch-pool' || !!registryTxid

      let satsPerMb
      let payoutAddress

      if (isRegistryRecord) {
        // Validate against the facts stored at intake, forever. No registry
        // lookup of any kind happens on this path.
        if (typeof epochSatsPerMb !== 'number' || !Number.isFinite(epochSatsPerMb) || epochSatsPerMb <= 0 ||
          typeof storedPayoutAddress !== 'string' || !storedPayoutAddress) {
          console.error(`Pin claim deferred: registry record ${registryTxid || '(unknown epoch)'} is missing the epoch facts stored at intake. Keeping the record for retry.`)
          markNonDefinitive()
          return false
        }

        satsPerMb = epochSatsPerMb
        payoutAddress = storedPayoutAddress
      } else {
        // Phase-1 records stay priced by the static config they were accepted
        // under. Enabling the registry later must not retroactively re-price
        // them either.
        satsPerMb = this.config.satsPerMb
        payoutAddress = this.config.payoutAddress
      }

      const paymentCheck = validatePayment({
        satsPaid,
        fileSizeBytes: fileSize,
        satsPerMb,
        payoutAddress,
        acceptBchPayment: this.config.acceptBchPayment
      })

      if (!paymentCheck.valid) {
        // Only a definitive payment failure (insufficient sats, or pays no
        // address) may cause the caller to delete the record. Misconfiguration
        // and address-canonicalisation failures keep the claim for retry.
        const definitive = paymentCheck.details.startsWith('F5:') ||
          paymentCheck.details.startsWith('F2/F6:')
        if (!definitive) markNonDefinitive()
        console.error(`Pin claim rejected: ${paymentCheck.details}`)
        return false
      }

      console.log(`Pin claim accepted: ${paymentCheck.details}`)
      return true
    } catch (err) {
      // Fail closed: an unexpected error must not validate a claim, and it is
      // not a definitive payment/size failure, so the record is not deleted.
      console.error('Error in validateSizeAndPayment(): ', err)
      markNonDefinitive()
      return false
    }
  }

  // This function wraps the IPFS get() function so that it can be called by
  // the retry queue.
  async _getCid (inObj = {}) {
    const { cid } = inObj

    try {
      console.log(`Trying to download CID ${cid}...`)

      // This command seems to be hanging and not downloading the files.
      await this.adapters.ipfs.ipfs.blockstore.get(cid)

      // This way throws a 'not a file' error when processing Token Tiger JSON files.
      // Trying alternate way to download file
      // const fs = this.adapters.ipfs.ipfs.fs
      // const chunks = []
      // for await (const buf of fs.cat(cid)) {
      //   // console.info(buf)
      //   chunks.push(buf)
      // }
      // console.log(`CID ${cid} downloaded successfully. chunks.length: ${chunks.length}`)

      // Get the file size and other stats on the file.
      const stats = await this.adapters.ipfs.ipfs.fs.stat(cid)
      // console.log('file stats: ', stats)

      let fileSize = Number(stats.fileSize)

      // Handle the case where the CID is a directory.
      // fileSize === undefined means it's a directory.
      // fileSize === 0 means the download failed.
      if (!fileSize) {
        // console.log(`cid ${cid} has a file size of: `, fileSize)

        // list cid content
        const contentArray = []
        for await (const file of this.adapters.ipfs.ipfs.fs.ls(cid)) {
          contentArray.push(file)
        }
        // console.log('_getCid() Handling directory corner case.contentArray: ', contentArray)

        // Get the size of each file in the directory.
        let totalSize = 0
        for (const file of contentArray) {
          const thisFileSize = file.size
          totalSize += Number(thisFileSize)
        }
        console.log(`Total size of directory ${cid} is: ${totalSize}`)
        fileSize = totalSize
      }

      return fileSize

      // const fs = this.adapters.ipfs.ipfs.fs
      // const chunks = []
      // for await (const buf of fs.cat(cid)) {
      //   // console.info(buf)
      //   chunks.push(buf)
      // }
      // console.log('File downloaded successfully.')
      //
      // const fileBuf = Buffer.from(chunks)
      // return fileBuf
    } catch (err) {
      console.error('Error in _getCid(): ', err)
      throw err
    }
  }

  // This function is a wrapper for _getCid(). If _getCid() does not resolve
  // within 5 minutes, then this function will reject the Promise with an error.
  // This prevents _getCid from blocking downloads of other CIDs for too long.
  async _getCidWithTimeout (inObj = {}) {
    return new Promise((resolve, reject) => {
      const { cid } = inObj

      // The Promise will reject after a period of time.
      const timeout = 60000 * 5 // 5 minutes
      const timer = setTimeout(() => {
        console.log(`CID ${cid} did not finish downloading after ${timeout / 60000} minutes`)
        reject(new Error(`Operation timed out after ${timeout} ms`))
      }, timeout)

      this._getCid(inObj)
        .then((result) => {
          console.log(`Finished downloading CID ${cid}`)
          // If the download is successful, then clear the timer and resolve with
          // the downloaded data.
          clearTimeout(timer)
          resolve(result)
        })
        .catch((err) => {
          // If there is an error, clear the timer and reject with that error.
          clearTimeout(timer)
          reject(err)
        })
    })
  }

  // Update the state to indicate that a download attempt is in progress for
  // this CID.
  trackPin (cid) {
    const obj = {
      // cid,
      created: new Date(),
      completed: false,
      isValid: true // Assume valid
    }

    if (!this.pinTracker[cid]) {
      this.pinTracker[cid] = obj
      this.pinTrackerCnt++
    }

    // console.log(`pinTracker has ${this.pinTrackerCnt} entries.`)

    return this.pinTracker[cid]
  }

  // Returns true if the CID is already being tracked. Otherwise returns false.
  pinIsBeingTracked (cid) {
    const thisPromise = this.pinTracker[cid]

    if (thisPromise) return true

    return false
  }

  // Remove a pin from the tracker.
  removePinFromTracker (cid) {
    if (this.pinTracker[cid]) {
      delete this.pinTracker[cid]
      this.pinTrackerCnt = Math.max(0, this.pinTrackerCnt - 1)
    }

    return true
  }

  // This is called by the /ipfs/pin-status/:cid REST API endpoint.
  // It returns the pinning status of the file identied by the CID.
  async getPinStatus (inObj = {}) {
    try {
      const { cid } = inObj

      if (!cid) throw new Error('CID is undefined')

      const Pins = this.adapters.localdb.Pins
      const existingModel = await Pins.find({ cid })
      console.log(`existingModel for CID ${cid}: `, existingModel)

      return existingModel[0]
    } catch (err) {
      console.error('Error in use-cases/ipfs.js/getPinStatus()')
      throw err
    }
  }

  // This is called by the /ipfs/pin-by-payment/:txid REST API endpoint and by
  // the getPinByPayment JSON-RPC case (used by the consumer relay). It returns
  // a projected, schema-versioned document describing the pin claim that is
  // backed by a BCH payment txid.
  async getPinByPayment (inObj = {}) {
    try {
      const raw = inObj.txid

      // BCH txids are hex and case-insensitive, so normalize before validating:
      // a pasted UPPERCASE txid must resolve, and a trailing space must not 422.
      const txid = typeof raw === 'string' ? raw.trim().toLowerCase() : ''

      if (!txid) {
        const err = new Error('txid is required.')
        err.status = 422
        throw err
      }

      if (!/^[0-9a-f]{64}$/.test(txid)) {
        const err = new Error(
          `txid must be a 64-character hex transaction ID. Received: "${raw}"`
        )
        err.status = 422
        throw err
      }

      const Pins = this.adapters.localdb.Pins

      // The supporting unique index is a *collation* index, so the query has to
      // carry the same collation (see TXID_COLLATION above). Do not replace
      // this with a case-insensitive $regex: this route is public and hot.
      const pin = await Pins.findOne({ proofOfBurnTxid: txid })
        .collation(TXID_COLLATION)

      // No $or on `pobTxids`: it is unindexed, so every unknown txid would be a
      // collection scan. Superseded payment txids therefore 404 (design O1).
      if (!pin) {
        const err = new Error(`No pin claim is backed by payment txid ${txid}.`)
        err.status = 404
        throw err
      }

      return this._formatPinByPayment(pin)
    } catch (err) {
      console.error('Error in use-cases/ipfs.js/getPinByPayment(): ', err)
      throw err
    }
  }

  // This is called by the getPinByClaim JSON-RPC case (used by the consumer
  // relay when it resolves a claim txid). A PS010 claim names its payment in
  // the claim OP_RETURN; it does not spend the payment, so the payment txid
  // cannot be recovered from vin[0]. The pin record carries the claim txid, so
  // this is an exact-match lookup on that field.
  //
  // Claims are unique on-chain, but the determinism of this lookup must not
  // depend on that: a claim retry submits the same claim txid twice, so two
  // rows could otherwise carry the same `claimTxid`. processPinClaim() guards
  // against minting that second row (C1), and the unique partial collation
  // index `claimTxid_unique_ci` from scripts/dedupe-claim-txid.js enforces one
  // row per claim txid at the database level. The index is migration-only and
  // is deliberately not declared in the schema (mongoose autoIndex on a dirty
  // DB would break startup).
  //
  // A renewal mints a NEW claim txid and advances it on the SAME row
  // (handleRenewal); the superseded claim txid goes to the `claimTxids`
  // history, which this lookup deliberately does not search. An exact
  // claimTxid match is deterministic given the unique index; there is
  // deliberately no "latest wins" logic here.
  async getPinByClaim (inObj = {}) {
    try {
      const raw = inObj.txid

      // BCH txids are hex and case-insensitive, so normalize before validating:
      // a pasted UPPERCASE txid must resolve, and a trailing space must not 422.
      const txid = typeof raw === 'string' ? raw.trim().toLowerCase() : ''

      if (!txid) {
        const err = new Error('txid is required.')
        err.status = 422
        throw err
      }

      if (!/^[0-9a-f]{64}$/.test(txid)) {
        const err = new Error(
          `txid must be a 64-character hex transaction ID. Received: "${raw}"`
        )
        err.status = 422
        throw err
      }

      const Pins = this.adapters.localdb.Pins

      // The supporting index is a *collation* index, so the query has to carry
      // the same collation (see TXID_COLLATION above). Do not replace this
      // with a case-insensitive $regex: this route is public and hot.
      const pin = await Pins.findOne({ claimTxid: txid })
        .collation(TXID_COLLATION)

      if (!pin) {
        const err = new Error(`No pin claim has claim txid ${txid}.`)
        err.status = 404
        throw err
      }

      return this._formatPinByPayment(pin)
    } catch (err) {
      console.error('Error in use-cases/ipfs.js/getPinByClaim(): ', err)
      throw err
    }
  }

  // This is called by the hasBlock JSON-RPC case (§3 T3 of
  // docs/requirements-pin-integrity-scoring.md). It is a possession proof: the
  // caller supplies a fresh nonce per probe and gets back
  // sha256(nonce || block_1 || ... || block_N) over the block bytes this node
  // has stored locally. Raw bytes never leave the node. Only a caller that
  // knows the plaintext (the scorer's canary manifest) can verify the proof, and
  // a fresh nonce defeats replaying a proof captured earlier.
  //
  // The read is strictly offline: blockstore.get() is called with
  // { offline: true }, so a CID this node does not store returns has:false
  // instead of silently fetching it from the network (which would prove
  // nothing about local possession).
  async hasBlock (inObj = {}) {
    try {
      const { cid, nonce } = inObj

      if (typeof cid !== 'string' || !cid.trim()) {
        const err = new Error('cid is required.')
        err.status = 422
        throw err
      }

      if (typeof nonce !== 'string' || !nonce) {
        const err = new Error('nonce is required.')
        err.status = 422
        throw err
      }

      if (nonce.length > HAS_BLOCK_MAX_NONCE_LENGTH) {
        const err = new Error(
          `nonce must be at most ${HAS_BLOCK_MAX_NONCE_LENGTH} characters. Received ${nonce.length}.`
        )
        err.status = 422
        throw err
      }

      let rootCid
      try {
        rootCid = CID.parse(cid)
      } catch {
        const err = new Error(`cid is not a valid CID: "${cid}"`)
        err.status = 422
        throw err
      }

      const helia = this.adapters.ipfs.ipfs

      let blockBytes
      try {
        blockBytes = await this._walkBlockBytes(helia, rootCid)
      } catch (err) {
        // A request-level failure (e.g. the DAG is over the block cap) keeps its
        // status and is reported as an error. Anything else is an offline miss:
        // this node does not hold the file, which is a valid, honest negative
        // for the caller - not an RPC error.
        if (err.status) throw err

        console.log(`hasBlock(): CID ${cid} is not available in the local blockstore: ${err.message}`)
        return { has: false }
      }

      const hash = createHash('sha256')
      hash.update(Buffer.from(nonce))
      for (const bytes of blockBytes) hash.update(Buffer.from(bytes))

      return {
        has: true,
        blockCount: blockBytes.length,
        proof: hash.digest('hex')
      }
    } catch (err) {
      console.error('Error in use-cases/ipfs.js/hasBlock(): ', err)
      throw err
    }
  }

  // Read the block bytes of a file DAG from the local blockstore, root first,
  // depth-first in DAG link order - the same deterministic order as
  // ipfs-unixfs-exporter, but at the block level so the proof covers exactly the
  // bytes this node stores. Raw blocks (and any non dag-pb block) are leaves.
  // Every read is offline; a missing block rejects. Iterative so a deep DAG
  // cannot exhaust the call stack before the block cap stops it.
  async _walkBlockBytes (helia, rootCid) {
    const blocks = []
    const stack = [rootCid]

    while (stack.length > 0) {
      if (blocks.length >= HAS_BLOCK_MAX_BLOCKS) {
        const err = new Error(
          `File has more than ${HAS_BLOCK_MAX_BLOCKS} blocks. A hasBlock proof is limited to that many.`
        )
        err.status = 422
        throw err
      }

      const cid = stack.pop()
      const bytes = await helia.blockstore.get(cid, { offline: true })
      blocks.push(bytes)

      if (cid.code !== dagPb.code) continue

      // Push the links in reverse so they are popped in DAG order.
      const { Links } = dagPb.decode(bytes)
      for (let i = Links.length - 1; i >= 0; i--) {
        stack.push(Links[i].Hash)
      }
    }

    return blocks
  }

  // Format a pin record for the /ipfs/pin-by-payment/:txid document.
  // Only the fields named here are returned. The raw payment and claim TX
  // objects (pobTxDetails, claimTxDetails, ~5 KB each) and the internal retry
  // bookkeeping must never leak into a public verifiability document.
  _formatPinByPayment (pin) {
    // A Mongoose document exposes its fields through toObject(); direct
    // property access works either way, so accept both shapes.
    const doc = pin && typeof pin.toObject === 'function' ? pin.toObject() : pin

    const {
      proofOfBurnTxid, cid, filename, claimTxid, validClaim, dataPinned,
      satsPaid, payoutAddress, paymentKind, address, fileSize, recordTime,
      lighthouseStatus, lighthouseCid, registryTxid, epochValidFromHeight,
      epochSatsPerMb
    } = doc

    // §2.4: `validClaim: false` wins over `dataPinned` — a rejected claim never
    // becomes `pinned`. `null`/undefined means validation has not finished.
    // The derivation lives in src/entities/pin-status.js so that
    // scripts/dedupe-claim-txid.js ranks a duplicate row exactly as this
    // document reports it.
    const pinStatus = derivePinStatus({ dataPinned, validClaim })

    const out = {
      schemaVersion: 1,
      success: true,
      paymentTxid: proofOfBurnTxid,
      proofOfBurnTxid,
      cid,
      filename,
      claimTxid,
      pinStatus,
      validClaim,
      dataPinned,
      pinned: dataPinned,
      satsPaid,
      paid: satsPaid,
      payoutAddress,
      paymentKind,
      address,
      fileSize,
      recordTime,
      recordedAt: new Date(recordTime).toISOString(),
      time: recordTime,
      lighthouseStatus,
      lighthouseCid,
      downloadLink: `${this.config.domainName}/ipfs/download/${cid}`,
      viewLink: `${this.config.domainName}/ipfs/view/${cid}`
    }

    // Registry-tier provenance. Omitted (not null/undefined) for Phase-1
    // records so a client can test for presence.
    if (registryTxid !== undefined && registryTxid !== null) out.registryTxid = registryTxid
    if (epochValidFromHeight !== undefined && epochValidFromHeight !== null) out.epochValidFromHeight = epochValidFromHeight
    if (epochSatsPerMb !== undefined && epochSatsPerMb !== null) out.epochSatsPerMb = epochSatsPerMb

    return out
  }

  // Download a pinned file to a client, given its CID.
  // The 'file' is differentiated from a CID, in that the file has a pin claim
  // which has been validated, and the file has been downloaded and pinned already.
  async downloadFile (inObj = {}) {
    try {
      const { cid, name, listDir } = inObj
      if (!cid) throw new Error('CID is undefined')

      const Pins = this.adapters.localdb.Pins
      const LocalPins = this.adapters.localdb.LocalPins

      let existingModel = await Pins.findOne({ cid })
      let dbSource = 'Pins'

      // Fall back to local pin metadata when no Pin Claim model exists.
      if (!existingModel) {
        existingModel = await LocalPins.findOne({ CID: cid })
        dbSource = 'LocalPins'
      }
      // console.log('existingModel: ', existingModel)

      // Display summary debug data on the model.
      try {
        let formattedModel
        if (dbSource === 'Pins') {
          const { validClaim, dataPinned, address, proofOfBurnTxid, claimTxid, paymentKind, satsPaid, payoutAddress, recordTime } = existingModel
          formattedModel = { dbSource, validClaim, dataPinned, address, proofOfBurnTxid, claimTxid, paymentKind, satsPaid, payoutAddress, recordTime, cid, filename: existingModel.filename }
        } else {
          const { fileSize, datePinned } = existingModel
          formattedModel = { dbSource, dataPinned: true, fileSize, datePinned, cid, filename: existingModel.filename }
        }
        console.log(`db model data: ${JSON.stringify(formattedModel, null, 2)}`)
      } catch (err) { }

      if (!existingModel) {
        throw new Error(`Database model for CID ${cid} does not exist.`)
      }

      // Only Pin Claim records track dataPinned. Local pins are saved after pinning.
      if (dbSource === 'Pins' && !existingModel.dataPinned) {
        throw new Error('File has not been pinned. Not available.')
      }

      const helia = this.adapters.ipfs.ipfs

      // list cid content
      const contentArray = []
      for await (const file of helia.fs.ls(cid)) {
        contentArray.push(file)
      }
      // console.log('contentArray', contentArray)

      // If a name is not provided, detect if the provided cid is a directory or a single file.
      /**
      *  If the cid is a directory
       * The next block of code sends a html page with a list of links with the file names into the directory.
       * Skipping this code delivers directly the first file detected in the directory.
       */
      const isDir = contentArray[0].path.match('/') // TODO : looking for a better way to detect if is a directory
      console.log('isDir: ', isDir, contentArray[0])
      // 'listDir' is a flag to ignore this code on /download endpoint.
      if (isDir && !name && listDir) {
        console.log('This CID is a directory')
        const stream = new Stream.Readable({ read () { } })
        for (let i = 0; i < contentArray.length; i++) {
          const cont = contentArray[i]
          // List all paths excluding root path.
          if (cont.path !== cid) {
            // Add links to the gateway with the format  cid/:filename
            stream.push(`<a href='${this.config.domainName}/ipfs/view/${cid}/${cont.name}' >/${cont.name} ( CID:  ${cont.cid} )</a><hr />`)
          }
        }

        stream.push(null)
        // return fileName as html because the controller the library <mime.lookup> sends it as html
        return { filename: contentArray[0].name + '.html', readStream: stream }
      } else {
        console.log('This CID is not a directory.')
      }

      let fullCid = cid
      // if endpoint path does not have a provided name, looking into content array for
      // file names.
      if (!name) {
        console.log('Looking for filename.')
        for (let i = 0; i < contentArray.length; i++) {
          const cont = contentArray[i]
          // if a content name is different than the provided cid, possibly means the provided cid is a directory
          if (cont.name !== cid) {
            // Choose the first file found into ipfs node.
            fullCid = `${cid}/${cont.name}`
            break
          }
        }
      } else {
        console.log(`filename is ${name}`)
        // if the endpoint path its  /cid/:filename
        fullCid = `${cid}/${name}`
      }

      console.log('creating buffer')
      // Convert the file to a Buffer.
      const fileChunks = []
      for await (const chunk of helia.fs.cat(fullCid)) {
        fileChunks.push(chunk)
      }
      const fileBuf = Buffer.concat(fileChunks)
      console.log('buffer created')

      // Convert the Buffer into a readable stream
      console.log('converting buffer to stream')
      const bufferToStream = (myBuffer) => {
        const tmp = new Duplex()
        tmp.push(myBuffer)
        tmp.push(null)
        return tmp
      }
      const readStream = bufferToStream(fileBuf)

      const filename = existingModel.filename
      console.log('returning stream. downloadFile() done.')

      return { filename, readStream }
    } catch (err) {
      console.error('Error in use-cases/ipfs.js/dowloadFile()')
      throw err
    }
  }

  // Try to download a random CID.
  // This is used to try to download any random CID. It is not restricted to
  // Pin Claims. This can be used to download CIDs from other nodes on the
  // network that have a file privately pinned.
  async downloadCid (inObj = {}) {
    try {
      const { cid } = inObj
      if (!cid) throw new Error('CID is undefined')

      const helia = this.adapters.ipfs.ipfs

      console.log('Attemping to download CID: ', cid)

      // list cid content
      const contentArray = []
      for await (const file of helia.fs.ls(cid)) {
        console.log('file: ', file)
        contentArray.push(file)
      }
      // console.log('contentArray', contentArray)

      // If a name is not provided, detect if the provided cid is a directory or a single file.
      /**
      *  If the cid is a directory
       * The next block of code sends a html page with a list of links with the file names into the directory.
       * Skipping this code delivers directly the first file detected in the directory.
       */
      // const isDir = contentArray[0].path.match('/') // TODO : looking for a better way to detect if is a directory
      // console.log('isDir: ', isDir, contentArray[0])
      // // 'listDir' is a flag to ignore this code on /download endpoint.
      // if (isDir && !name && listDir) {
      //   console.log('This CID is a directory')
      //   const stream = new Stream.Readable({ read () { } })
      //   for (let i = 0; i < contentArray.length; i++) {
      //     const cont = contentArray[i]
      //     // List all paths excluding root path.
      //     if (cont.path !== cid) {
      //       // Add links to the gateway with the format  cid/:filename
      //       stream.push(`<a href='${this.config.domainName}/ipfs/view/${cid}/${cont.name}' >/${cont.name} ( CID:  ${cont.cid} )</a><hr />`)
      //     }
      //   }

      //   stream.push(null)
      //   // return fileName as html because the controller the library <mime.lookup> sends it as html
      //   return { filename: contentArray[0].name + '.html', readStream: stream }
      // } else {
      //   console.log('This CID is not a directory.')
      // }

      const fullCid = cid
      // // if endpoint path does not have a provided name, looking into content array for
      // // file names.
      // if (!name) {
      //   console.log('Looking for filename.')
      //   for (let i = 0; i < contentArray.length; i++) {
      //     const cont = contentArray[i]
      //     // if a content name is different than the provided cid, possibly means the provided cid is a directory
      //     if (cont.name !== cid) {
      //       // Choose the first file found into ipfs node.
      //       fullCid = `${cid}/${cont.name}`
      //       break
      //     }
      //   }
      // } else {
      //   console.log(`filename is ${name}`)
      //   // if the endpoint path its  /cid/:filename
      //   fullCid = `${cid}/${name}`
      // }

      console.log('creating buffer')
      // Convert the file to a Buffer.
      const fileChunks = []
      for await (const chunk of helia.fs.cat(fullCid)) {
        fileChunks.push(chunk)
      }
      const fileBuf = Buffer.concat(fileChunks)
      console.log('buffer created')

      // Convert the Buffer into a readable stream
      console.log('converting buffer to stream')
      const bufferToStream = (myBuffer) => {
        const tmp = new Duplex()
        tmp.push(myBuffer)
        tmp.push(null)
        return tmp
      }
      const readStream = bufferToStream(fileBuf)

      // const filename = existingModel.filename
      console.log('returning stream. downloadCid() done.')

      return { readStream }
    } catch (err) {
      console.error('Error in use-cases/ipfs.js/dowloadCid()')
      throw err
    }
  }

  // Get the last 20 pin claim entries added to the database.
  async getPinClaims (inObj = {}) {
    try {
      console.log('inObj: ', inObj)

      const PAGE_SIZE = 20
      const page = inObj.page || 1 // Default to first page if not specified
      const skip = (page - 1) * PAGE_SIZE

      const Pins = this.adapters.localdb.Pins

      // Get total count for pagination info
      const totalPins = await Pins.countDocuments({})
      const totalPages = Math.ceil(totalPins / PAGE_SIZE)

      // Get paginated results, pre-sorted by recordTime descending
      const sortedPins = await Pins.find({})
        .sort({ recordTime: -1 })
        .skip(skip)
        .limit(PAGE_SIZE)

      const pins = sortedPins.map(thisPin => {
        // Extract selected properties for export
        const {
          proofOfBurnTxid,
          cid,
          claimTxid,
          address,
          filename,
          validClaim,
          dataPinned,
          paymentKind,
          satsPaid,
          payoutAddress,
          recordTime,
          fileSize
        } = thisPin

        const downloadLink = `${this.config.domainName}/ipfs/download/${cid}`
        const viewLink = `${this.config.domainName}/ipfs/view/${cid}`

        return {
          proofOfBurnTxid,
          cid,
          claimTxid,
          address,
          filename,
          validClaim,
          dataPinned,
          paymentKind,
          satsPaid,
          payoutAddress,
          recordTime,
          downloadLink,
          viewLink,
          fileSize
        }
      })

      return {
        success: true,
        pagination: {
          currentPage: page,
          totalPages,
          pageSize: PAGE_SIZE,
          totalItems: totalPins
        },
        pins
      }
    } catch (err) {
      console.error('Error in use-cases/ipfs.js/getPinClaims()')
      throw err
    }
  }

  // Get an array of pins that have a validClaim property of null.
  async getUnprocessedPins () {
    try {
      const Pins = this.adapters.localdb.Pins
      const pins = await Pins.find({ validClaim: null })
      // console.log(`getUnprocessedPins(): ${JSON.stringify(pins, null, 2)}`)

      return pins
    } catch (err) {
      console.error('Error in use-cases/ipfs.js/getUnprocessedPins(): ', err)
      throw err
    }
  }

  async pinLocalFile (inObj = {}) {
    try {
      const { file } = inObj

      const filename = file.originalFilename
      const size = file.size
      console.log(`File ${filename} with size ${size} bytes recieved.`)

      // Reject if file is bigger than 100 MB.
      // const maxFileSize = 100000000
      // if (size > maxFileSize) {
      //   throw new Error(`File exceeds max file size of ${maxFileSize}`)
      // }

      const readStream = this.fs.createReadStream(file.filepath)
      // console.log('readStream: ', readStream)

      const fileObj = {
        path: filename,
        content: readStream
      }
      // console.log('fileObj: ', fileObj)

      const options = {
        cidVersion: 1,
        wrapWithDirectory: true
      }

      const fileData = await this.adapters.ipfs.ipfs.fs.addFile(fileObj, options)
      console.log('fileData: ', fileData)
      const cid = fileData.toString()

      try {
        // Pin the CID to the IPFS node.
        for await (const chunk of this.adapters.ipfs.ipfs.pins.add(fileData)) { console.log('ipfs add chunk: ', chunk) }

        // Add the file to the DHT for improved file sharing.
        await this.adapters.ipfs.ipfs.routing.provide(fileData)

        // Validate the data and create a new LocalPins entity.
        const localPinsEntity = this.localPinsEntity.validate({
          CID: cid,
          fileSize: size,
          filename
        })
        console.log('localPinsEntity: ', localPinsEntity)
        // Create a new LocalPins model.
        const localPinsModel = new this.adapters.localdb.LocalPins(localPinsEntity)
        // Save the model to the database.
        await localPinsModel.save()
      } catch (err) {
        // If the CID is already pinned, log a message and continue.
        if (err.message.includes('Already pinned')) {
          console.log(`CID ${cid} already pinned.`)
        } else {
          // If the CID is not pinned, throw an error.
          throw err
        }
      }

      return {
        success: true,
        cid
      }
    } catch (err) {
      console.error('Error in ipfs-use-cases.js/pinLocalFile()')
      throw err
    }
  }
}

export default IpfsUseCases
