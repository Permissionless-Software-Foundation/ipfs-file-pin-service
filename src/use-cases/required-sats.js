/*
  PS010 §3 fee schedule re-export.

  The normative definition of requiredSats() now lives in the shared
  psffpp-payments library, so the announcer and the pin-service cannot drift:

    requiredSats({ fileSizeBytes, satsPerMb }) =
        max( ceil( fileSizeBytes / 1e6 * satsPerMb ),
             ceil( 0.1 * satsPerMb ),
             546 )

  This module deliberately contains no arithmetic of its own. It exists only
  so existing pin-service importers keep working, and re-exports the two named
  constants they use. MIN_CHARGE_BYTES and DUST_SATS are forwarded unchanged
  from the library.
*/

export {
  requiredSats,
  MIN_CHARGE_BYTES,
  DUST_SATS
} from 'psffpp-payments/lib/pool-registry/index.js'

export { requiredSats as default } from 'psffpp-payments/lib/pool-registry/index.js'
