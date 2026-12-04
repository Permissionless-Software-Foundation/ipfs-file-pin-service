/*
  Prod-free concurrency test for the F9 store-level guard.

  The unit tests in ipfs.use-case.unit.js prove the E11000 -> F9 mapping against
  a mock. This test proves the thing the mapping depends on: that the
  migration's real unique-index spec makes the store reject the second of two
  concurrent claims for the same payment txid, and that the row left behind is
  the winner's row.

  `mongodb-memory-server` starts an ephemeral local mongod; no production
  database, no external service and no network call is made by the test itself.
  Set MONGOMS_SYSTEM_BINARY to use an already-installed mongod instead of the
  managed binary.

  mongodb-memory-server runs a standalone mongod (no replica set), so there are
  no transactions/sessions here and none are used: the guarantee under test is
  the unique index alone.
*/

import { assert } from 'chai'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'

import Pins from '../../../src/adapters/localdb/models/pins.js'
import { buildUniqueIndexSpec } from '../../../scripts/dedupe-proof-of-burn.js'
import {
  isDuplicateKeyError,
  normalizePaymentTxid
} from '../../../src/lib/payment-txid.js'

const CID_A = 'bafybeicd455l7c6mxiogptqcg6md474qmzzmzobgzu4vfms4wnek2hxguy'
const CID_B = 'bafybeibnmm4t6vw7xw5v6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv'
const RACE_CIDS = [CID_A, CID_B]
const PAYMENT_TXID = 'aa'.repeat(32)

// A single pair of inserts can serialise (one finishes before the other even
// reaches the server) and look green without ever racing. Repeat the whole
// scenario so at least one round actually overlaps.
const RACE_ROUNDS = 10

// One distinct, lower-case 64-char hex txid per round, so a row left over from
// an earlier round can never satisfy this round's uniqueness assertion.
function paymentTxidForRound (round) {
  return normalizePaymentTxid('aa'.repeat(31) + round.toString(16).padStart(2, '0'))
}

describe('#F9 payment-txid unique index (concurrency)', function () {
  // The managed mongod can take a few seconds to start on a cold cache.
  this.timeout(120000)

  let mongoServer

  before(async () => {
    const binary = process.env.MONGOMS_SYSTEM_BINARY
      ? { systemBinary: process.env.MONGOMS_SYSTEM_BINARY }
      : undefined

    mongoServer = await MongoMemoryServer.create({
      binary,
      instance: { dbName: 'f9-atomic' }
    })
    await mongoose.connect(mongoServer.getUri())

    // Build the migration's index on the real Pins model. The app never creates
    // this index itself (autoIndex on a dirty DB would break startup); this is
    // exactly what scripts/dedupe-proof-of-burn.js --apply creates in prod.
    const spec = buildUniqueIndexSpec()
    await Pins.collection.createIndex(spec.key, spec.options)
  })

  after(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.dropDatabase()
      await mongoose.disconnect()
    }
    if (mongoServer) await mongoServer.stop()
  })

  beforeEach(async () => {
    await Pins.deleteMany({})
  })

  it('should build the migration index spec on the real Pins model', async () => {
    const spec = buildUniqueIndexSpec()
    const indexes = await Pins.collection.indexes()
    const index = indexes.find(idx => idx.name === spec.options.name)

    assert.exists(index)
    assert.isTrue(index.unique)
    assert.deepEqual(index.key, spec.key)
    assert.equal(index.collation.locale, spec.options.collation.locale)
    assert.equal(Number(index.collation.strength), spec.options.collation.strength)
    assert.equal(index.partialFilterExpression.proofOfBurnTxid.$type, 'string')
  })

  it(`should let exactly one of two racing claims win, keep the winner's CID and reject the loser with E11000 (${RACE_ROUNDS} rounds)`, async () => {
    const spec = buildUniqueIndexSpec()

    for (let round = 0; round < RACE_ROUNDS; round++) {
      const label = `round ${round + 1}/${RACE_ROUNDS}`
      const paymentTxid = paymentTxidForRound(round)

      await Pins.deleteMany({})

      // Both inserts are dispatched before either is awaited. Awaiting them
      // serially would let the first one commit and turn the "race" into a
      // plain duplicate on an already-settled row.
      const results = await Promise.allSettled([
        new Pins({ proofOfBurnTxid: paymentTxid, cid: RACE_CIDS[0] }).save(),
        new Pins({ proofOfBurnTxid: paymentTxid, cid: RACE_CIDS[1] }).save()
      ])

      const fulfilled = results.filter(result => result.status === 'fulfilled')
      const rejected = results.filter(result => result.status === 'rejected')

      assert.lengthOf(fulfilled, 1, `${label}: exactly one insert must fulfil (got ${fulfilled.length})`)
      assert.lengthOf(rejected, 1, `${label}: exactly one insert must be rejected (got ${rejected.length})`)

      // Which insert won this round? Its row must be the one that survives.
      const winnerCid = RACE_CIDS[results.findIndex(result => result.status === 'fulfilled')]
      const loserCid = RACE_CIDS[results.findIndex(result => result.status === 'rejected')]

      // The shape processPinClaim() converts to F9.
      const err = rejected[0].reason
      assert.equal(err.code, 11000, `${label}: loser must carry the E11000 code F9 maps from`)
      assert.equal(err.name, 'MongoServerError', `${label}: loser must be in the MongoServerError family`)
      assert.isTrue(isDuplicateKeyError(err), `${label}: isDuplicateKeyError() must classify the loser as the F9 duplicate`)

      // Pin the constraint the loser tripped. Without this, a future *different*
      // unique index on the collection could satisfy the duplicate assertion.
      assert.deepEqual(err.keyPattern, spec.key, `${label}: the duplicate must be on the payment-txid key`)
      assert.include(err.message, `index: ${spec.options.name}`, `${label}: the duplicate must come from ${spec.options.name}`)

      // Exactly one row for the normalized txid, and it is the winner's. A
      // keeper-flip (dedupe keeping the wrong row, or the loser's document
      // landing first) must fail here.
      assert.equal(await Pins.countDocuments({ proofOfBurnTxid: paymentTxid }), 1, `${label}: exactly one row must survive`)
      const survivors = await Pins.find({ proofOfBurnTxid: paymentTxid })
      assert.lengthOf(survivors, 1, `${label}: exactly one document must survive`)
      assert.equal(survivors[0].cid, winnerCid, `${label}: the surviving row must be the winner's CID`)
      assert.notEqual(survivors[0].cid, loserCid, `${label}: the surviving row must not be the loser's CID`)
    }
  })

  it('should enforce case-insensitive uniqueness under the collated index', async () => {
    await new Pins({ proofOfBurnTxid: PAYMENT_TXID, cid: CID_A }).save()

    try {
      await new Pins({ proofOfBurnTxid: PAYMENT_TXID.toUpperCase(), cid: CID_B }).save()
      assert.fail('Unexpected code path')
    } catch (err) {
      assert.equal(err.code, 11000)
    }
  })
})
