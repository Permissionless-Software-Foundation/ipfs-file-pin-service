/*
  Unit tests for the PS010 v2.0.0 fee schedule helper (requiredSats).

  PS010 §3.2/§3.3 (amended 2026-12-24) sets a flat 4,000-sat minimum payment:
    requiredSats({ fileSizeBytes, satsPerMb }) =
        max(ceil(fileSizeBytes * satsPerMb / 1e6), 4000)
  with a zero rate yielding zero.
*/

// Public npm libraries
import { assert } from 'chai'

// Local libraries
import {
  requiredSats,
  MIN_PAYMENT_SATS,
  MIN_CHARGE_BYTES,
  DUST_SATS
} from '../../../src/use-cases/required-sats.js'
import { requiredSats as sharedRequiredSats } from 'psffpp-payments'

// Test-only reference implementation of the current PS010 §3.3 rule. It exists
// purely to prove the re-exported shared definition matches the rule stated in
// the spec; production code must not use it.
function specRequiredSats ({ fileSizeBytes, satsPerMb }) {
  const BYTES_PER_MB = 1000000
  if (satsPerMb === 0) return 0
  const meteredSats = Math.ceil((fileSizeBytes * satsPerMb) / BYTES_PER_MB)
  return Math.max(meteredSats, MIN_PAYMENT_SATS)
}

describe('#requiredSats', () => {
  describe('behavioural equality with the PS010 §3.3 rule', () => {
    const cases = [
      { fileSizeBytes: 0, satsPerMb: 2000 },
      { fileSizeBytes: 1, satsPerMb: 2000 },
      { fileSizeBytes: 50000, satsPerMb: 2000 },
      { fileSizeBytes: 90000, satsPerMb: 2000 },
      { fileSizeBytes: 99000, satsPerMb: 2000 },
      { fileSizeBytes: 100000, satsPerMb: 2000 },
      { fileSizeBytes: 100000, satsPerMb: 5084 },
      { fileSizeBytes: 100000, satsPerMb: 5700 },
      { fileSizeBytes: 50000, satsPerMb: 6000 },
      { fileSizeBytes: 100001, satsPerMb: 6000 },
      { fileSizeBytes: 700000, satsPerMb: 5700 },
      { fileSizeBytes: 1000000, satsPerMb: 2000 },
      { fileSizeBytes: 1000000, satsPerMb: 5700 },
      { fileSizeBytes: 1500000, satsPerMb: 3333 },
      { fileSizeBytes: 2000000, satsPerMb: 5700 },
      { fileSizeBytes: 100000000, satsPerMb: 2000 },
      { fileSizeBytes: 1000, satsPerMb: 12345 }
    ]

    it('should return exactly the spec-rule result on every boundary case', () => {
      for (const input of cases) {
        assert.equal(requiredSats(input), specRequiredSats(input), JSON.stringify(input))
      }
    })

    it('should expose the boundary constants', () => {
      // MIN_PAYMENT_SATS keeps a Number contract (the shared library exports
      // 4000n BigInt); bch-payment.js math depends on that.
      assert.equal(MIN_PAYMENT_SATS, 4000)
      assert.equal(typeof MIN_PAYMENT_SATS, 'number')
      // Legacy constants remain exported for API compatibility only.
      assert.equal(MIN_CHARGE_BYTES, 100000)
      assert.equal(DUST_SATS, 546)
      assert.equal(typeof DUST_SATS, 'number')
    })
  })

  describe('normative flat minimum payment in the shared definition', () => {
    it('should demand 4,000 sats for 90 KB @ 2000 sats/MB, from the shared function', () => {
      // Price alone: ceil(90000 * 2000 / 1e6) = 180.
      // PS010 §3.3 lifts it to the flat 4,000-sat minimum payment.
      assert.equal(
        sharedRequiredSats({ fileSizeBytes: 90000, satsPerMb: 2000 }),
        4000
      )

      // The pin-service re-exports that definition, so it quotes the same 4,000.
      assert.equal(
        requiredSats({ fileSizeBytes: 90000, satsPerMb: 2000 }),
        4000
      )
    })

    it('should apply the flat minimum payment to a zero-byte file in the shared function', () => {
      // max(0, 4000) = 4000 for a non-zero rate.
      assert.equal(
        sharedRequiredSats({ fileSizeBytes: 0, satsPerMb: 2000 }),
        4000
      )
    })

    it('should return identical values from the re-export and the shared function', () => {
      const cases = [
        { fileSizeBytes: 0, satsPerMb: 2000 },
        { fileSizeBytes: 1, satsPerMb: 2000 },
        { fileSizeBytes: 1, satsPerMb: 10 },
        { fileSizeBytes: 50000, satsPerMb: 2000 },
        { fileSizeBytes: 90000, satsPerMb: 2000 },
        { fileSizeBytes: 100000, satsPerMb: 2000 },
        { fileSizeBytes: 100000, satsPerMb: 5084 },
        { fileSizeBytes: 100000, satsPerMb: 5700 },
        { fileSizeBytes: 50000, satsPerMb: 6000 },
        { fileSizeBytes: 100001, satsPerMb: 6000 },
        { fileSizeBytes: 700000, satsPerMb: 5700 },
        { fileSizeBytes: 1000000, satsPerMb: 2000 },
        { fileSizeBytes: 1000000, satsPerMb: 5700 },
        { fileSizeBytes: 1500000, satsPerMb: 3333 },
        { fileSizeBytes: 2000000, satsPerMb: 5700 },
        { fileSizeBytes: 100000000, satsPerMb: 2000 },
        { fileSizeBytes: 1000, satsPerMb: 12345 }
      ]

      for (const input of cases) {
        assert.equal(requiredSats(input), sharedRequiredSats(input), JSON.stringify(input))
      }
    })
  })

  describe('flat 4,000-sat minimum payment', () => {
    it('should charge the minimum for a 1-byte file at 2000 sats/MB', () => {
      const result = requiredSats({ fileSizeBytes: 1, satsPerMb: 2000 })

      assert.equal(result, 4000)
    })

    it('should charge the minimum for a 90 KB file at 2000 sats/MB', () => {
      // 90 KB meters at 180 sats; the flat 4,000-sat minimum dominates.
      const result = requiredSats({ fileSizeBytes: 90000, satsPerMb: 2000 })

      assert.equal(result, 4000)
    })

    it('should charge the minimum for a zero-byte file', () => {
      const result = requiredSats({ fileSizeBytes: 0, satsPerMb: 2000 })

      assert.equal(result, 4000)
    })

    it('should charge the minimum for exactly 100 KB at 5700 sats/MB', () => {
      // 100 KB * 5700 / 1e6 = 570 sats, below the flat 4,000-sat minimum.
      const result = requiredSats({ fileSizeBytes: 100000, satsPerMb: 5700 })

      assert.equal(result, 4000)
    })

    it('should charge the minimum for 700 KB at 5700 sats/MB (just below crossover)', () => {
      // ceil(700000 * 5700 / 1e6) = 3990 sats -> 4,000 minimum payment.
      const result = requiredSats({ fileSizeBytes: 700000, satsPerMb: 5700 })

      assert.equal(result, 4000)
    })

    it('should charge the minimum for a high rate that still meters below it', () => {
      // 50 KB at 6000 sats/MB meters 300 sats -> 4,000 minimum payment.
      const result = requiredSats({ fileSizeBytes: 50000, satsPerMb: 6000 })

      assert.equal(result, 4000)
    })

    it('should charge the minimum when the metered amount is below it (99 KB)', () => {
      const result = requiredSats({ fileSizeBytes: 99000, satsPerMb: 2000 })

      assert.equal(result, 4000)
    })

    it('should floor the production rate (5084) at the minimum payment', () => {
      assert.equal(requiredSats({ fileSizeBytes: 100000, satsPerMb: 5084 }), 4000)
      assert.equal(requiredSats({ fileSizeBytes: 1000, satsPerMb: 5084 }), 4000)
    })
  })

  describe('metering', () => {
    it('should meter 1 MB at 5700 sats/MB (above the minimum payment)', () => {
      const result = requiredSats({ fileSizeBytes: 1000000, satsPerMb: 5700 })

      assert.equal(result, 5700)
    })

    it('should meter 2 MB at 5700 sats/MB', () => {
      const result = requiredSats({ fileSizeBytes: 2000000, satsPerMb: 5700 })

      assert.equal(result, 11400)
    })

    it('should meter 1 MB at 2000 sats/MB only up to the 4,000-sat minimum', () => {
      const result = requiredSats({ fileSizeBytes: 1000000, satsPerMb: 2000 })

      assert.equal(result, 4000)
    })

    it('should round sub-satoshi amounts up (above the minimum payment)', () => {
      // 1 MB + 1 byte at 5700 sats/MB = 5700.0057 sats => 5701, above the
      // 4,000-sat minimum payment.
      const result = requiredSats({ fileSizeBytes: 1000001, satsPerMb: 5700 })

      assert.equal(result, 5701)
    })

    it('should meter a large file', () => {
      // 100 MB at 2000 sats/MB per year = 200,000 sats.
      const result = requiredSats({ fileSizeBytes: 100000000, satsPerMb: 2000 })

      assert.equal(result, 200000)
    })

    it('should meter with a non-round rate', () => {
      // 1.5 MB at 3333 sats/MB = 4999.5 sats => 5000 sats.
      const result = requiredSats({ fileSizeBytes: 1500000, satsPerMb: 3333 })

      assert.equal(result, 5000)
    })

    it('should meter with a rate that is not a multiple of 10', () => {
      // 1 MB at 12345 sats/MB = 12345 sats, above the 4,000-sat minimum.
      const result = requiredSats({ fileSizeBytes: 1000000, satsPerMb: 12345 })

      assert.equal(result, 12345)
    })
  })

  describe('input validation', () => {
    it('should throw if fileSizeBytes is missing', () => {
      try {
        requiredSats({ satsPerMb: 2000 })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'fileSizeBytes')
      }
    })

    it('should throw if fileSizeBytes is negative', () => {
      try {
        requiredSats({ fileSizeBytes: -1, satsPerMb: 2000 })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'fileSizeBytes')
      }
    })

    it('should throw if satsPerMb is missing (fail closed)', () => {
      try {
        requiredSats({ fileSizeBytes: 1000 })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'satsPerMb')
      }
    })

    it('should throw if satsPerMb is negative', () => {
      try {
        requiredSats({ fileSizeBytes: 1000, satsPerMb: -1 })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'satsPerMb')
      }
    })

    it('should return 0 for a zero rate, as the shared definition does', () => {
      // The normative shared definition returns 0 for a zero rate, leaving
      // rejection policy to the caller: with no price there is nothing to round
      // up, and the minimum payment must not manufacture a charge.
      // validatePayment() rejects a non-positive rate before pricing (F7).
      assert.equal(requiredSats({ fileSizeBytes: 1000, satsPerMb: 0 }), 0)
      assert.equal(sharedRequiredSats({ fileSizeBytes: 1000, satsPerMb: 0 }), 0)
    })

    it('should accept a decimal-string rate, as the normative library does', () => {
      // psffpp-payments intentionally accepts safe integers, decimal strings
      // and BigInt. The re-export must not re-implement stricter parsing.
      assert.equal(requiredSats({ fileSizeBytes: 1000, satsPerMb: '2000' }), 4000)
    })
  })
})
