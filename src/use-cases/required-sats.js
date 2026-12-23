/*
  PS010 §3.3 normative definition, re-exported.

  PS010 §3.2/§3.3 (amended 2026-12-24, specifications PR #13) sets a flat
  4,000-sat minimum payment INSIDE the shared requiredSats():

    requiredSats({ fileSizeBytes, satsPerMb }) =
        max( ceil( fileSizeBytes / 1e6 * satsPerMb ),  // metered charge
             4000 )                                     // flat minimum payment

  A zero satsPerMb rate yields zero (the minimum payment does not manufacture a
  price when there is no rate). That definition lives in the shared
  psffpp-payments library and only there. This module re-exports it so the
  pin-service has exactly one source of truth: it re-derives no floor from
  fileSizeBytes and adds no bound of its own.

  MIN_PAYMENT_SATS is re-exported as the Number 4000 (coerced from the shared
  4000n BigInt) because callers in this repo, e.g. minimumAcceptedSats() in
  bch-payment.js, mix it into Number arithmetic (Math.floor/Math.max).
  requiredSats() itself already returns a Number for any amount within
  Number.MAX_SAFE_INTEGER via the library's normalizeResult().

  DUST_SATS (546) and MIN_CHARGE_BYTES (100,000) remain re-exported as legacy
  API compatibility values only; the shared requiredSats() no longer uses them.
*/

import {
  requiredSats,
  MIN_PAYMENT_SATS as SHARED_MIN_PAYMENT_SATS,
  DUST_SATS as SHARED_DUST_SATS
} from 'psffpp-payments'

export { requiredSats, MIN_CHARGE_BYTES } from 'psffpp-payments'

// Number view of the normative flat minimum payment, so downstream Number math
// stays valid. The value is not defined here: it comes from the shared library.
const MIN_PAYMENT_SATS = Number(SHARED_MIN_PAYMENT_SATS)

// Legacy Number view of the BCH dust limit (subsumed by MIN_PAYMENT_SATS).
const DUST_SATS = Number(SHARED_DUST_SATS)

export { MIN_PAYMENT_SATS, DUST_SATS }

export default requiredSats
