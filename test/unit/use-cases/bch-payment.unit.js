/*
  Unit tests for the PS010 v2.0.0 BCH payment validation library.
*/

// Public npm libraries
import { assert } from 'chai'

// Local libraries
import {
  decodeCashAddress,
  decodeMainnetAddress,
  normalizeAddress,
  normalizeMainnetAddress,
  sumSatsToPayout,
  minimumAcceptedSats,
  validatePayment
} from '../../../src/use-cases/bch-payment.js'

// The default Phase-1 payout address (a P2PKH address from the PSF 'pinning'
// wallet). Locking payload:
// bitcoincash:P2PKH:efb0b43fb6c6afb927cdb90e98409acdec16e12f
const PAYOUT_ADDRESS = 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr'

// The same P2PKH payload on testnet. It must never compare equal to the
// mainnet address.
const TESTNET_PAYOUT_ADDRESS = 'bchtest:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9u0sut59ll'

// Another valid BCH address, generated with the reference cashaddr encoder.
const OTHER_ADDRESS = 'bitcoincash:qqkg30ryje97al52htqwvveha538y7gttywut3cdqv'

// A P2SH20 address (hash 0xc0ffee...), generated with the reference encoder.
const P2SH20_ADDRESS = 'bitcoincash:prq0lmsqqqqqqqqqqqqqqqqqqqqqqqqqqq4newya47'

// A P2SH32 address (32-byte hash of 0x11), generated with the reference encoder.
const P2SH32_ADDRESS = 'bitcoincash:pvg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zch7f55mh'

// The same P2SH32 payload as P2SH32_ADDRESS, encoded for testnet. The decoder
// accepts it for reference parity; no validation entry point may.
const TESTNET_P2SH32_ADDRESS = 'bchtest:pvg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zms0hv8w9'

// A chipnet-style regtest encoding of the same payload.
const BCHREG_P2SH32_ADDRESS = 'bchreg:pvg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zw6aatsed'

// A deliberately invalid encoding: version byte declares P2SH20 (size bits 0)
// but the payload carries a 32-byte hash. The checksum is valid, so only the
// type/size rule can reject it.
const MISMATCHED_P2SH_ADDRESS = 'bitcoincash:ppzyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygz664w4fg'

// Build a payment TX fixture. Values are in BCH, as reported by bch-js.
function paymentTx (outputs = []) {
  return {
    txid: 'f5e4b4b7df7b1bdd8f0a5a1b3f6b7e8d9c0a1b2c3d4e5f60718293a4b5c6d7e8',
    vin: [{ txid: 'aa11bb22cc33dd44ee55ff6600112233445566778899aabbccddeeff00112233', vout: 0, address: OTHER_ADDRESS, value: 0.01 }],
    vout: outputs
  }
}

describe('#bch-payment', () => {
  describe('#decodeCashAddress', () => {
    it('should decode a P2PKH address', () => {
      const result = decodeCashAddress(PAYOUT_ADDRESS)

      assert.equal(result.prefix, 'bitcoincash')
      assert.equal(result.addressType, 'P2PKH')
      assert.equal(result.hash, 'efb0b43fb6c6afb927cdb90e98409acdec16e12f')
      assert.equal(result.lockingPayload, 'bitcoincash:P2PKH:efb0b43fb6c6afb927cdb90e98409acdec16e12f')
    })

    it('should decode a P2SH20 address', () => {
      const result = decodeCashAddress(P2SH20_ADDRESS)

      assert.equal(result.addressType, 'P2SH20')
      assert.equal(result.hash, 'c0ffee0000000000000000000000000000000000')
      assert.equal(result.lockingPayload, 'bitcoincash:P2SH20:c0ffee0000000000000000000000000000000000')
    })

    it('should decode a genuine P2SH32 address payload', () => {
      const result = decodeCashAddress(P2SH32_ADDRESS)

      assert.equal(result.addressType, 'P2SH32')
      assert.equal(result.sizeBits, 3)
      assert.equal(result.hash.length, 64)
      assert.equal(result.lockingPayload, `bitcoincash:P2SH32:${'11'.repeat(32)}`)
    })

    it('should reject an address whose payload length contradicts its size nibble', () => {
      try {
        decodeCashAddress(MISMATCHED_P2SH_ADDRESS)

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'does not match its version byte')
        assert.include(err.message, 'declared 20 bytes')
      }
    })

    it('should accept an address without a prefix (defaults to bitcoincash)', () => {
      const result = decodeCashAddress(PAYOUT_ADDRESS.replace('bitcoincash:', ''))

      assert.equal(result.lockingPayload, 'bitcoincash:P2PKH:efb0b43fb6c6afb927cdb90e98409acdec16e12f')
    })

    it('should accept an all-uppercase address', () => {
      const result = decodeCashAddress(PAYOUT_ADDRESS.toUpperCase())

      assert.equal(result.lockingPayload, 'bitcoincash:P2PKH:efb0b43fb6c6afb927cdb90e98409acdec16e12f')
    })

    it('should reject an empty address', () => {
      try {
        decodeCashAddress('')

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'empty')
      }
    })

    it('should reject a non-string address', () => {
      try {
        decodeCashAddress(12345)

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'must be a string')
      }
    })

    it('should reject an address that mixes case', () => {
      try {
        decodeCashAddress('bitcoincash:qRhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr')

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'mixes upper and lower case')
      }
    })

    it('should reject a bad checksum', () => {
      try {
        decodeCashAddress('bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcq')

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Invalid CashAddr checksum')
      }
    })

    it('should reject an invalid character', () => {
      try {
        decodeCashAddress('bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjc1')

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Invalid CashAddr character')
      }
    })

    it('should reject token-aware (SLP) address forms', () => {
      try {
        decodeCashAddress('simpleledger:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr')

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'not accepted')
      }
    })

    it('should reject an unsupported network prefix', () => {
      try {
        decodeCashAddress('ecash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr')

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Unsupported address prefix')
      }
    })

    it('should still decode a testnet address (reference parity; validation rejects it)', () => {
      const result = decodeCashAddress(TESTNET_PAYOUT_ADDRESS)

      assert.equal(result.prefix, 'bchtest')
      assert.equal(result.lockingPayload, 'bchtest:P2PKH:efb0b43fb6c6afb927cdb90e98409acdec16e12f')
    })
  })

  describe('#decodeMainnetAddress / #normalizeMainnetAddress', () => {
    it('should accept a mainnet address', () => {
      const result = decodeMainnetAddress(PAYOUT_ADDRESS)

      assert.equal(result.prefix, 'bitcoincash')
      assert.equal(normalizeMainnetAddress(PAYOUT_ADDRESS), `bitcoincash:P2PKH:${result.hash}`)
    })

    it('should normalize a prefix-less mainnet address to a bitcoincash: payload', () => {
      const result = normalizeMainnetAddress(PAYOUT_ADDRESS.replace('bitcoincash:', ''))

      assert.equal(result, 'bitcoincash:P2PKH:efb0b43fb6c6afb927cdb90e98409acdec16e12f')
    })

    it('should accept a mainnet P2SH32 pool address', () => {
      assert.equal(normalizeMainnetAddress(P2SH32_ADDRESS), `bitcoincash:P2SH32:${'11'.repeat(32)}`)
    })

    it('should reject a testnet address with a distinct mainnet-only message', () => {
      try {
        decodeMainnetAddress(TESTNET_P2SH32_ADDRESS)

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'not a mainnet (bitcoincash:) address')
        assert.include(err.message, 'bchtest')
        assert.include(err.message, 'mainnet only')
      }
    })

    it('should reject a bchreg address', () => {
      try {
        normalizeMainnetAddress(BCHREG_P2SH32_ADDRESS)

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'bchreg')
        assert.include(err.message, 'mainnet only')
      }
    })
  })

  describe('#normalizeAddress', () => {
    it('should produce the same payload for prefix-less and prefixed forms', () => {
      const a = normalizeAddress(PAYOUT_ADDRESS)
      const b = normalizeAddress(PAYOUT_ADDRESS.replace('bitcoincash:', ''))

      assert.equal(a, b)
    })

    it('should keep P2SH20 and P2SH32 payloads distinct', () => {
      assert.notEqual(normalizeAddress(P2SH20_ADDRESS), normalizeAddress(P2SH32_ADDRESS))
    })

    it('should keep mainnet and testnet addresses with the same payload distinct', () => {
      assert.notEqual(normalizeAddress(PAYOUT_ADDRESS), normalizeAddress(TESTNET_PAYOUT_ADDRESS))
    })

    it('should still compare a genuine P2SH32 address by its prefixed payload', () => {
      assert.equal(normalizeAddress(P2SH32_ADDRESS), `bitcoincash:P2SH32:${'11'.repeat(32)}`)
    })
  })

  describe('#sumSatsToPayout', () => {
    it('should sum multiple outputs to the payout address', () => {
      const txDetails = paymentTx([
        { value: 0.00002, n: 0, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } },
        { value: 0.00001, n: 1, scriptPubKey: { addresses: [PAYOUT_ADDRESS.replace('bitcoincash:', '')] } },
        { value: 0.0048, n: 2, scriptPubKey: { addresses: [OTHER_ADDRESS] } }
      ])

      const result = sumSatsToPayout({ txDetails, payoutAddress: PAYOUT_ADDRESS })

      assert.equal(result.satsPaid, 3000)
      assert.equal(result.matchedOutputs, 2)
      assert.equal(result.otherAddressOutputs, 1)
    })

    it('should read the address from a top-level vout property (psf-slp-indexer shape)', () => {
      const txDetails = paymentTx([
        { value: 0.00002, n: 0, address: PAYOUT_ADDRESS }
      ])

      const result = sumSatsToPayout({ txDetails, payoutAddress: PAYOUT_ADDRESS })

      assert.equal(result.satsPaid, 2000)
    })

    it('should ignore OP_RETURN and other non-payout outputs', () => {
      const txDetails = paymentTx([
        { value: 0, n: 0, scriptPubKey: { type: 'nulldata' } },
        { value: 0.5, n: 1, scriptPubKey: { addresses: [OTHER_ADDRESS] } }
      ])

      const result = sumSatsToPayout({ txDetails, payoutAddress: PAYOUT_ADDRESS })

      assert.equal(result.satsPaid, 0)
      assert.equal(result.matchedOutputs, 0)
      assert.equal(result.nonAddressOutputs, 1)
    })

    it('should not count an unnormalizable output address', () => {
      const txDetails = paymentTx([
        { value: 1, n: 0, scriptPubKey: { addresses: ['not-an-address'] } }
      ])

      const result = sumSatsToPayout({ txDetails, payoutAddress: PAYOUT_ADDRESS })

      assert.equal(result.satsPaid, 0)
      assert.equal(result.canonicalizationErrors, 1)
    })

    it('should throw if the payout address cannot be normalized (F8)', () => {
      const txDetails = paymentTx([
        { value: 0.00002, n: 0, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }
      ])

      try {
        sumSatsToPayout({ txDetails, payoutAddress: 'not-an-address' })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Invalid CashAddr')
      }
    })

    it('should throw for a testnet payout address instead of comparing it', () => {
      const txDetails = paymentTx([
        { value: 0.00002, n: 0, scriptPubKey: { addresses: [PAYOUT_ADDRESS] } }
      ])

      try {
        sumSatsToPayout({ txDetails, payoutAddress: TESTNET_PAYOUT_ADDRESS })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'not a mainnet (bitcoincash:) address')
      }
    })

    it('should never count a testnet output address as payment to the mainnet payout', () => {
      const txDetails = paymentTx([
        { value: 1, n: 0, scriptPubKey: { addresses: [TESTNET_PAYOUT_ADDRESS] } }
      ])

      const result = sumSatsToPayout({ txDetails, payoutAddress: PAYOUT_ADDRESS })

      assert.equal(result.satsPaid, 0)
      assert.equal(result.matchedOutputs, 0)
      assert.equal(result.canonicalizationErrors, 1)
    })

    it('should throw if the TX has no vout array', () => {
      try {
        sumSatsToPayout({ txDetails: {}, payoutAddress: PAYOUT_ADDRESS })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'vout array')
      }
    })
  })

  describe('#minimumAcceptedSats', () => {
    it('should bound the 98% tolerance below by the flat 4,000-sat minimum payment', () => {
      // 50 KB @ 2000 sats/MB => required 4,000 (flat minimum payment); 98% is
      // 3,920, but the minimum payment dominates, so the floor is 4,000.
      const result = minimumAcceptedSats({ fileSizeBytes: 50000, satsPerMb: 2000 })

      assert.equal(result, 4000)
    })

    it('should use integer math (required * 98 / 100), not float multiplication', () => {
      // 1 MB @ 5700 sats/MB => required 5,700 (above the minimum payment);
      // 98% = 5,586.
      const result = minimumAcceptedSats({ fileSizeBytes: 1000000, satsPerMb: 5700 })

      assert.equal(result, 5586)
    })

    it('should apply the tolerance above the minimum payment floor', () => {
      // 2 MB @ 5700 sats/MB => required 11,400, 98% = 11,172, above 4,000.
      const result = minimumAcceptedSats({ fileSizeBytes: 2000000, satsPerMb: 5700 })

      assert.equal(result, 11172)
    })
  })

  describe('#validatePayment', () => {
    it('should pass when the payment covers the requirement', () => {
      const result = validatePayment({
        satsPaid: 5700,
        fileSizeBytes: 1000000,
        satsPerMb: 5700,
        payoutAddress: PAYOUT_ADDRESS
      })

      assert.equal(result.valid, true)
      assert.equal(result.required, 5700)
      assert.equal(result.minimumAccepted, 5586)
    })

    it('should pass exactly at the 98% boundary', () => {
      const result = validatePayment({
        satsPaid: 5586,
        fileSizeBytes: 1000000,
        satsPerMb: 5700,
        payoutAddress: PAYOUT_ADDRESS
      })

      assert.equal(result.valid, true)
    })

    it('should fail one satoshi below the 98% boundary (F5)', () => {
      const result = validatePayment({
        satsPaid: 5585,
        fileSizeBytes: 1000000,
        satsPerMb: 5700,
        payoutAddress: PAYOUT_ADDRESS
      })

      assert.equal(result.valid, false)
      assert.include(result.details, 'F5')
      assert.equal(result.required, 5700)
      assert.equal(result.minimumAccepted, 5586)
    })

    it('should enforce the flat 4,000-sat minimum payment on small files (F5)', () => {
      // 10 KB @ 2000 sats/MB meters 20 sats, so required = 4,000 and the
      // minimum payment floor keeps minimumAccepted at 4,000 (no 98% dip).
      const below = validatePayment({
        satsPaid: 3999,
        fileSizeBytes: 10000,
        satsPerMb: 2000,
        payoutAddress: PAYOUT_ADDRESS
      })
      assert.equal(below.valid, false)
      assert.include(below.details, 'F5')
      assert.equal(below.required, 4000)
      assert.equal(below.minimumAccepted, 4000)

      const exact = validatePayment({
        satsPaid: 4000,
        fileSizeBytes: 10000,
        satsPerMb: 2000,
        payoutAddress: PAYOUT_ADDRESS
      })
      assert.equal(exact.valid, true)
    })

    it('should fail when nothing was paid to the payout address (F2/F6)', () => {
      const result = validatePayment({
        satsPaid: 0,
        fileSizeBytes: 1000,
        satsPerMb: 2000,
        payoutAddress: PAYOUT_ADDRESS
      })

      assert.equal(result.valid, false)
      assert.include(result.details, 'F2/F6')
    })

    it('should fail closed when SATS_PER_MB is unset (F7)', () => {
      const result = validatePayment({
        satsPaid: 100000,
        fileSizeBytes: 1000,
        satsPerMb: null,
        payoutAddress: PAYOUT_ADDRESS
      })

      assert.equal(result.valid, false)
      assert.include(result.details, 'F7')
      assert.include(result.details, 'SATS_PER_MB')
    })

    it('should fail closed when PAYOUT_ADDRESS is unset (F7)', () => {
      const result = validatePayment({
        satsPaid: 100000,
        fileSizeBytes: 1000,
        satsPerMb: 2000,
        payoutAddress: undefined
      })

      assert.equal(result.valid, false)
      assert.include(result.details, 'F7')
      assert.include(result.details, 'PAYOUT_ADDRESS')
    })

    it('should fail closed when PAYOUT_ADDRESS is not a valid address (F8)', () => {
      const result = validatePayment({
        satsPaid: 100000,
        fileSizeBytes: 1000,
        satsPerMb: 2000,
        payoutAddress: 'not-an-address'
      })

      assert.equal(result.valid, false)
      assert.include(result.details, 'F8')
    })

    it('should fail closed when PAYOUT_ADDRESS is a testnet address (F8, mainnet only)', () => {
      const result = validatePayment({
        satsPaid: 100000,
        fileSizeBytes: 1000,
        satsPerMb: 2000,
        payoutAddress: TESTNET_PAYOUT_ADDRESS
      })

      assert.equal(result.valid, false)
      assert.include(result.details, 'F8')
      assert.include(result.details, 'mainnet')
    })

    it('should reject everything when BCH payments are disabled', () => {
      const result = validatePayment({
        satsPaid: 100000,
        fileSizeBytes: 1000,
        satsPerMb: 2000,
        payoutAddress: PAYOUT_ADDRESS,
        acceptBchPayment: false
      })

      assert.equal(result.valid, false)
      assert.include(result.details, 'ACCEPT_BCH_PAYMENT')
    })

    it('should fail closed on an unusable file size (F1)', () => {
      const result = validatePayment({
        satsPaid: 100000,
        fileSizeBytes: undefined,
        satsPerMb: 2000,
        payoutAddress: PAYOUT_ADDRESS
      })

      assert.equal(result.valid, false)
      assert.include(result.details, 'F1')
    })
  })
})
