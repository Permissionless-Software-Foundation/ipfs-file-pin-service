/*
  Pin Status Entity

  One canonical definition of what a pin record's status *is*, derived from the
  two fields that carry it (`dataPinned`, `validClaim`). It lives in its own
  module so that every consumer derives the same label from the same record:

  - src/use-cases/ipfs.js `_formatPinByPayment()` (the public pin document),
  - scripts/dedupe-claim-txid.js (which compares duplicate rows for the same
    claim txid and must never disagree with the app about how strong a row's
    evidence is).

  PS010 §2.4: `validClaim: false` wins over `dataPinned` - a rejected claim can
  never be reported as `pinned` even if some earlier code path set
  `dataPinned: true`. `validClaim: null`/undefined means validation has not
  finished, so a row that has not been validated yet is `pending` (the weakest
  truthful state) rather than `awaiting-pin`.

  LEGACY ROWS WITH NO `validClaim` KEY. `{ dataPinned: true }` with the key absent
  derives `pending`, exactly like `validClaim: null`: the row says the bytes are
  pinned but nobody has validated the claim yet, so it must not be reported (or
  ranked by the migration) as `pinned`. That is the same rule
  `_formatPinByPayment()` has always applied, and it deliberately means the
  migration will not silently upgrade an unvalidated legacy row: a validated
  `pinned` row outranks it even if the legacy row is older.

  A stored `pinStatus` field is never trusted. The module derives the label from
  `dataPinned` / `validClaim` only, so a stale/corrupt `pinStatus` key cannot
  change either the public document or the migration's keeper choice.

  Do not duplicate this logic elsewhere: a second copy is exactly how a
  migration and the API end up disagreeing about whether a row is `pinned`.
*/

export const PIN_STATUS = Object.freeze({
  PINNED: 'pinned',
  AWAITING_PIN: 'awaiting-pin',
  PENDING: 'pending',
  REJECTED: 'rejected'
})

// Derive the pinStatus label for a pin record. Accepts a plain object or a
// mongoose document (both expose the fields as properties).
export function derivePinStatus (doc) {
  const { dataPinned, validClaim } = doc || {}

  let pinStatus = dataPinned ? PIN_STATUS.PINNED : PIN_STATUS.AWAITING_PIN
  if (validClaim === false) pinStatus = PIN_STATUS.REJECTED
  if (validClaim === null || validClaim === undefined) pinStatus = PIN_STATUS.PENDING

  return pinStatus
}

export default derivePinStatus
