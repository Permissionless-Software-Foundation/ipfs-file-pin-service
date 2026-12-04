/*
  Unit tests for the payment-txid helpers shared by the claim path and the F9
  migration script.
*/

import { assert } from 'chai'

import {
  TXID_COLLATION,
  normalizePaymentTxid,
  buildF9Details,
  isDuplicateKeyError
} from '../../../src/lib/payment-txid.js'

const TXID = 'aa'.repeat(32)

describe('#payment-txid', () => {
  describe('#TXID_COLLATION', () => {
    it('should be the en/strength-2 collation used by the migration index', () => {
      assert.deepEqual({ ...TXID_COLLATION }, { locale: 'en', strength: 2 })
      assert.isTrue(Object.isFrozen(TXID_COLLATION))
    })
  })

  describe('#normalizePaymentTxid', () => {
    it('should lowercase a txid', () => {
      assert.equal(normalizePaymentTxid(TXID.toUpperCase()), TXID)
    })

    it('should trim surrounding whitespace', () => {
      assert.equal(normalizePaymentTxid(`  ${TXID}\n`), TXID)
    })

    it('should return null for non-strings and blank strings', () => {
      for (const value of [undefined, null, 42, {}, [], '', '   ']) {
        assert.isNull(normalizePaymentTxid(value))
      }
    })
  })

  describe('#buildF9Details', () => {
    it('should build the canonical F9 soft-reject message', () => {
      const details = buildF9Details(TXID, 'bafycid')

      assert.equal(
        details,
        `F9: Payment TX ${TXID} is already claimed by CID bafycid. One payment txid may back only one pin claim.`
      )
    })
  })

  describe('#isDuplicateKeyError', () => {
    it('should recognise a Mongoose MongoServerError with code 11000', () => {
      const err = Object.assign(new Error('E11000 duplicate key error'), {
        code: 11000,
        name: 'MongoServerError',
        keyPattern: { proofOfBurnTxid: 1 }
      })

      assert.isTrue(isDuplicateKeyError(err))
    })

    it('should recognise a MongoBulkWriteError with writeErrors', () => {
      const err = Object.assign(new Error('bulk write failed'), {
        name: 'MongoBulkWriteError',
        writeErrors: [{ code: 11000 }]
      })

      assert.isTrue(isDuplicateKeyError(err))
    })

    it('should recognise a wrapped error that keeps the E11000 message', () => {
      const err = Object.assign(new Error('E11000 duplicate key error'), {
        name: 'MongoServerError'
      })

      assert.isTrue(isDuplicateKeyError(err))
    })

    it('should not convert a duplicate-key error from a different index', () => {
      const err = Object.assign(new Error('E11000 duplicate key error'), {
        code: 11000,
        name: 'MongoServerError',
        keyPattern: { _id: 1 }
      })

      assert.isFalse(isDuplicateKeyError(err))
    })

    it('should not convert unrelated errors', () => {
      assert.isFalse(isDuplicateKeyError(null))
      assert.isFalse(isDuplicateKeyError(new Error('disk full')))
      assert.isFalse(isDuplicateKeyError(Object.assign(new Error('timeout'), { code: 89 })))
    })
  })
})
