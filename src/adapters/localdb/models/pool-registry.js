/*
  Database model for the PS010 pool registry (PS010 infra-changes deliverable #4).

  One document per accepted PSP1 announcement, plus an optional synthetic
  "seed" document (`registryTxid: 'seed'`) used only for ops bootstrap when
  Mongo is empty.

  Both heights are BCH block heights and are stored as JavaScript Numbers. They
  must be safe integers. `satsPerMb` is also stored as a Number; a registry rate
  above Number.MAX_SAFE_INTEGER (9,007,199,254,740,991 sats/MB) is rejected on
  sync rather than silently rounded. That bound is deliberately far beyond any
  realistic pin price; it exists so arithmetic in validation cannot lose
  precision.
*/

// Global npm libraries
import mongoose from 'mongoose'

const MAX_SAFE = Number.MAX_SAFE_INTEGER

function isSafeHeight (value) {
  return Number.isSafeInteger(value) && value >= 0
}

function isSeedTxid (value) {
  return value === 'seed'
}

const PoolRegistry = new mongoose.Schema({
  // The announcement TX's displayed txid (or the literal 'seed').
  registryTxid: { type: String, required: true, unique: true, index: true },
  // P2SH pool deposit address from the announcement record.
  poolAddress: { type: String, required: true },
  // Inclusive first block height at which this epoch is active.
  validFromHeight: {
    type: Number,
    required: true,
    min: 0,
    max: MAX_SAFE,
    validate: isSafeHeight
  },
  // Integer satoshis per decimal MB. Bounded by MAX_SAFE as documented above.
  satsPerMb: {
    type: Number,
    required: true,
    min: 1,
    max: MAX_SAFE,
    validate: value => Number.isSafeInteger(value) && value > 0
  },
  // Previous announcement txid, or 32 zero bytes at genesis. Retained in the
  // same display-hex form the PSP1 decoder returns.
  prevRegistryTxid: { type: String, required: true, default: '0'.repeat(64) },
  // The interim controller address that authorised the announcement. Kept for
  // audit; it is not used for comparison at validation time. Null when the
  // announcement was authorised by the council rule instead.
  controllerAddress: { type: String },
  // The council P2SH address that authorised the announcement, when the council
  // rule accepted it (PS009 v2). Audit only, like controllerAddress.
  councilAddress: { type: String },
  // Which auth rule authorised this epoch ('interim' | 'council'). Audit marker
  // for the transition window; not used for comparison at validation time.
  authTier: { type: String },
  // The PS009 v2 Approval Transaction that authorised a council announcement.
  approvalTxid: { type: String },
  // Block height of the announcement TX. Null/undefined when unknown.
  height: {
    type: Number,
    default: null,
    validate: value => value === null || value === undefined || isSafeHeight(value)
  },
  createdAt: { type: Date, default: Date.now },
  // Convenience marker for the synthetic bootstrap record.
  isSeed: { type: Boolean, default: false }
})

PoolRegistry.index({ validFromHeight: 1 })

// The seed marker is derived from registryTxid, so old documents (written
// before isSeed existed) still behave correctly.
PoolRegistry.pre('validate', function (next) {
  this.isSeed = isSeedTxid(this.registryTxid)
  next()
})

export default mongoose.model('pool-registry', PoolRegistry)
