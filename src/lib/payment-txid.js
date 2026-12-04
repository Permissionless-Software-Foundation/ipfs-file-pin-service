/*
  Payment-txid helpers shared by the claim path and the F9 migration.

  `proofOfBurnTxid` is the frozen DB/wire key that holds the BCH payment txid
  (PS010 §5.2). BCH txids are case-insensitive hex, so the claim path and the
  migration's unique index both compare them trimmed and lowercased, under the
  same en/strength-2 collation. Keeping the constant and the helpers in one
  module stops the app lookup and the migration index from drifting apart.
*/

// Case-insensitive but diacritic-sensitive: matches BCH txid comparison without
// folding unrelated characters together. The migration's unique index uses this
// same collation, so a query that specifies it can use the index.
export const TXID_COLLATION = Object.freeze({ locale: 'en', strength: 2 })

const DUPLICATE_KEY_CODES = new Set([11000, 11001])

// Canonical on-write form. A stray space or an upper-case hex digit must not
// create a second record that the collated unique index would then reject.
export function normalizePaymentTxid (value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return trimmed.toLowerCase()
}

// The single F9 message, used by both the pre-check and the E11000 path so the
// client sees exactly the same soft rejection whichever layer caught it.
export function buildF9Details (paymentTxid, existingCid) {
  return `F9: Payment TX ${paymentTxid} is already claimed by CID ${existingCid}. One payment txid may back only one pin claim.`
}

// MongoDB reports a unique-index conflict as E11000. Mongoose surfaces it as
// MongoServerError; bulk paths can surface MongoBulkWriteError or a wrapper
// with `writeErrors`. Only duplicate-key errors are convertible to F9; every
// other failure keeps propagating.
export function isDuplicateKeyError (err) {
  if (!err) return false

  const duplicate = DUPLICATE_KEY_CODES.has(err.code) ||
    DUPLICATE_KEY_CODES.has(err.cause?.code) ||
    (Array.isArray(err.writeErrors) && err.writeErrors.some(e => e && DUPLICATE_KEY_CODES.has(e.code))) ||
    ((err.name === 'MongoServerError' || err.name === 'MongoBulkWriteError' || err.name === 'BulkWriteError') &&
      /E11000 duplicate key/i.test(err.message || ''))

  if (!duplicate) return false

  // If the driver says which index collided, only convert the payment index.
  // An unlikely `_id` collision must keep propagating as a real error.
  const keyPattern = err.keyPattern
  if (keyPattern && typeof keyPattern === 'object' && Object.keys(keyPattern).length > 0) {
    return Object.prototype.hasOwnProperty.call(keyPattern, 'proofOfBurnTxid')
  }

  return true
}
