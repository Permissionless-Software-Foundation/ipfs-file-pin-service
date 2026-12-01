/*
  PS010 §3.2 price plus the pin-service's validator-side network bound.

  PS010 §3.2 defines the price (metered charge vs the 100 KB floor), and that
  normative definition lives in the shared psffpp-payments library:

    sharedRequiredSats({ fileSizeBytes, satsPerMb }) =
        max( ceil( fileSizeBytes / 1e6 * satsPerMb ),  // metered charge
             ceil( satsPerMb / 10 ) )                  // 100 KB minimum

  This module wraps it explicitly:

    requiredSats({ fileSizeBytes, satsPerMb }) =
        max( sharedRequiredSats({ fileSizeBytes, satsPerMb }), 546 )

  The 546-sat bound is a NETWORK guard, not a pricing rule: an output below
  the BCH dust limit cannot be relayed, so requiring less would quote an
  unpayable amount. It is an implementation choice, NOT part of §3.2, and
  needs a PS010 amendment to become normative (see the peer PR's
  docs/required-sats.md).

  MIN_CHARGE_BYTES is forwarded from the shared library. DUST_SATS is defined
  here because the dust bound belongs to this validator, not to the shared
  price formula.
*/

import { requiredSats as sharedRequiredSats } from 'psffpp-payments/lib/pool-registry/index.js'

export { MIN_CHARGE_BYTES } from 'psffpp-payments/lib/pool-registry/index.js'

// BCH standard dust limit. An output below this value is uneconomical to
// spend and relaying nodes refuse to broadcast it ("dust" rejection).
const DUST_SATS = 546

function requiredSats ({ fileSizeBytes, satsPerMb } = {}) {
  return Math.max(
    sharedRequiredSats({ fileSizeBytes, satsPerMb }),
    DUST_SATS
  )
}

export { requiredSats, DUST_SATS }

export default requiredSats
