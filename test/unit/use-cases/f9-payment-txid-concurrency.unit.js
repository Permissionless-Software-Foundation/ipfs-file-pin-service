/*
  Prod-free concurrency test for the F9 store-level guard.

  The unit tests in ipfs.use-case.unit.js prove the E11000 -> F9 mapping against
  a mock. This test proves the thing the mapping depends on: that the
  migration's real unique-index spec makes the store reject the second of two
  concurrent claims for the same payment txid.

  `mongodb-memory-server` starts an ephemeral local mongod; no production
  database, no external service and no network call is made by the test itself.
  Set MONGOMS_SYSTEM_BINARY to use an already-installed mongod instead of the
  managed binary.
*/

import { assert } from 'chai'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'

import Pins from '../../../src/adapters/localdb/models/pins.js'
import { buildUniqueIndexSpec } from '../../../scripts/dedupe-proof-of-burn.js'

const CID_A = 'bafybeicd455l7c6mxiogptqcg6md474qmzzmzobgzu4vfms4wnek2hxguy'
const CID_B = 'bafybeibnmm4t6vw7xw5v6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv'
const PAYMENT_TXID = 'aa'.repeat(32)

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

  it('should let exactly one of two parallel claims for the same payment win; the loser carries E11000', async () => {
    const results = await Promise.allSettled([
      new Pins({ proofOfBurnTxid: PAYMENT_TXID, cid: CID_A }).save(),
      new Pins({ proofOfBurnTxid: PAYMENT_TXID, cid: CID_B }).save()
    ])

    const fulfilled = results.filter(result => result.status === 'fulfilled')
    const rejected = results.filter(result => result.status === 'rejected')

    assert.lengthOf(fulfilled, 1)
    assert.lengthOf(rejected, 1)
    // The shape processPinClaim() converts to F9.
    assert.equal(rejected[0].reason.code, 11000)
    assert.equal(rejected[0].reason.name, 'MongoServerError')

    assert.equal(await Pins.countDocuments({ proofOfBurnTxid: PAYMENT_TXID }), 1)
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
