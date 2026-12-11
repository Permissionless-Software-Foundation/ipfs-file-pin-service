/*
  PS010 §3.3 normative definition, re-exported.

  PS010 §3.3 (amended 2026-12-11, specifications PR #12) makes the 546-sat BCH
  dust bound normative INSIDE the shared requiredSats():

    requiredSats({ fileSizeBytes, satsPerMb }) =
        max( ceil( fileSizeBytes / 1e6 * satsPerMb ),  // metered charge
             ceil( satsPerMb / 10 ),                   // 100 KB minimum
             546 )                                     // BCH dust bound

  That definition lives in the shared psffpp-payments library and only there.
  This module re-exports it so the pin-service has exactly one source of truth:
  it re-derives no floor from fileSizeBytes and adds no bound of its own.

  DUST_SATS is re-exported as the Number 546 (coerced from the shared 546n
  BigInt) because callers in this repo, e.g. minimumAcceptedSats() in
  bch-payment.js, mix it into Number arithmetic (Math.floor/Math.max).
  requiredSats() itself already returns a Number for any amount within
  Number.MAX_SAFE_INTEGER via the library's normalizeResult().
*/

import { requiredSats, DUST_SATS as SHARED_DUST_SATS } from 'psffpp-payments'

export { requiredSats, MIN_CHARGE_BYTES } from 'psffpp-payments'

// Number view of the normative BCH dust bound, so downstream Number math stays
// valid. The value is not defined here: it comes from the shared library.
const DUST_SATS = Number(SHARED_DUST_SATS)

export { DUST_SATS }

export default requiredSats
