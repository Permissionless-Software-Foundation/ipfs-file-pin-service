/*
  Database model for tracking pinned IPFS files.
*/

// Global npm libraries
import mongoose from 'mongoose'

// Local libraries
// import config from '../../../../config/index.js'

const Pin = new mongoose.Schema({
  // PS010 v2.0.0: this key is frozen and holds the BCH payment txid (payment
  // txid, field name retained; PS010 §5.2/§7.5). It is not a proof of burn.
  proofOfBurnTxid: { type: String },
  cid: { type: String },
  filename: { type: String },
  claimTxid: { type: String },
  // Historical name (frozen key); holds the BCH payment TX data.
  pobTxDetails: { type: Object },
  claimTxDetails: { type: Object },
  // PS010 v2.0.0 payment fields.
  paymentKind: { type: String, default: 'bch-payment' },
  satsPaid: { type: Number, default: 0 }, // Satoshis paid to payoutAddress
  payoutAddress: { type: String }, // Payout address the payment was validated against
  // Registry-tier provenance (PS010 deliverable #4). Optional: Phase-1 records
  // leave these unset. `epochValidFromHeight` is the claim-height-resolved
  // epoch's inclusive start height.
  registryTxid: { type: String },
  epochValidFromHeight: { type: Number },
  // The epoch rate in force when this claim was accepted. Persisted so the
  // retry path never re-resolves the registry or re-prices the claim.
  epochSatsPerMb: { type: Number },
  // Legacy PSF-token field: retained so old documents still load. New records
  // never write it (PS010 §8.2).
  tokensBurned: { type: Number },
  validClaim: { type: Boolean, default: null },
  dataPinned: { type: Boolean, default: false },
  address: { type: String, default: null },
  recordTime: { type: Number },
  downloadTries: { type: Number, default: 0 },
  lastDownloadAttempt: { type: Number, default: null }, // ms epoch of last download attempt
  nextRetryAt: { type: Number, default: 0 }, // ms epoch; 0 = immediately eligible
  fileSize: { type: Number, default: null }, // Size in bytes
  // Optional Lighthouse mirror result. null = not attempted (feature disabled
  // or legacy record), 'uploaded' = the bytes were uploaded to Lighthouse and
  // verified through its gateway, 'error' = the mirror failed. Legacy 'pinned'
  // values from the earlier PIN-CID attempt are treated as terminal. A mirror
  // failure never affects the local pin.
  lighthouseStatus: { type: String, default: null },
  lighthouseCid: { type: String, default: null }, // CID confirmed on Lighthouse
  // Mirror retry queue bookkeeping. mirrorTries counts failed Lighthouse mirror
  // attempts since the last success (reset to 0 on success). lastMirrorAttempt
  // is the ms epoch of the last mirror attempt, and nextMirrorRetryAt is the
  // ms epoch when the next retry becomes eligible (0 = immediately eligible).
  mirrorTries: { type: Number, default: 0 },
  lastMirrorAttempt: { type: Number, default: null }, // ms epoch of last mirror attempt
  nextMirrorRetryAt: { type: Number, default: 0 }, // ms epoch; 0 = immediately eligible
  claimTxids: { type: Array, default: [] },
  // Legacy name (frozen key): accumulates superseded BCH payment txids.
  pobTxids: { type: Array, default: [] }
})

export default mongoose.model('pin', Pin)
