/*
  Unit tests for scripts/dedupe-proof-of-burn.js

  These tests cover the reconciliation policy (which record survives), the
  dry-run/apply safety model, and the unique-index definition. Nothing here
  touches MongoDB: the collection is a stub.
*/

import { assert } from 'chai'
import sinon from 'sinon'

import * as migration from '../../../scripts/dedupe-proof-of-burn.js'

const TXID_A = 'aa'.repeat(32)
const TXID_A_UPPER = TXID_A.toUpperCase()
const TXID_B = 'bb'.repeat(32)

const ID_1 = '6123456789abcdef01234567'
const ID_2 = '6123456789abcdef01234568'
const ID_3 = '6123456789abcdef01234569'
const ID_4 = '6123456789abcdef01234570'

// Stub for a MongoDB collection. Only the four calls the migration makes are
// implemented, and every call is recorded so ordering can be asserted.
function makeFakeCollection ({ pins = [], indexes = [], indexError = null } = {}) {
  const calls = []
  return {
    calls,
    async find (filter, options) {
      calls.push({ op: 'find', filter, options })
      return { async toArray () { return pins } }
    },
    async deleteOne (query) {
      calls.push({ op: 'deleteOne', query })
      return { deletedCount: 1 }
    },
    async indexes () {
      calls.push({ op: 'indexes' })
      if (indexError) throw indexError
      return indexes
    },
    async createIndex (key, options) {
      calls.push({ op: 'createIndex', key, options })
      return options.name
    }
  }
}

function ops (collection) {
  return collection.calls.map(call => call.op)
}

describe('#dedupe-proof-of-burn migration script', () => {
  let sandbox

  beforeEach(() => {
    sandbox = sinon.createSandbox()
  })

  afterEach(() => {
    sandbox.restore()
  })

  describe('#normalizeTxid', () => {
    it('should lower-case a txid so grouping is case-insensitive', () => {
      assert.equal(migration.normalizeTxid(TXID_A_UPPER), TXID_A)
    })

    it('should trim surrounding whitespace', () => {
      assert.equal(migration.normalizeTxid(`  ${TXID_A}\n`), TXID_A)
    })

    it('should return null for missing, non-string or blank values', () => {
      assert.isNull(migration.normalizeTxid(undefined))
      assert.isNull(migration.normalizeTxid(null))
      assert.isNull(migration.normalizeTxid(42))
      assert.isNull(migration.normalizeTxid(''))
      assert.isNull(migration.normalizeTxid('   '))
    })
  })

  describe('#getCreatedAtMs', () => {
    it('should read a createdAt Date', () => {
      const doc = { createdAt: new Date('2025-01-02T03:04:05.000Z') }
      assert.equal(migration.getCreatedAtMs(doc), Date.parse('2025-01-02T03:04:05.000Z'))
    })

    it('should read a createdAt ISO string', () => {
      const doc = { createdAt: '2025-01-02T03:04:05.000Z' }
      assert.equal(migration.getCreatedAtMs(doc), Date.parse('2025-01-02T03:04:05.000Z'))
    })

    it('should prefer createdAt over recordTime', () => {
      const doc = { createdAt: 1000, recordTime: 9000 }
      assert.equal(migration.getCreatedAtMs(doc), 1000)
    })

    it('should fall back to recordTime (the Pin schema has no createdAt)', () => {
      const doc = { recordTime: 1743036530294 }
      assert.equal(migration.getCreatedAtMs(doc), 1743036530294)
    })

    it('should fall back to the ObjectId timestamp', () => {
      const doc = { _id: { getTimestamp: () => new Date('2024-05-06T07:08:09.000Z') } }
      assert.equal(migration.getCreatedAtMs(doc), Date.parse('2024-05-06T07:08:09.000Z'))
    })

    it('should fall back to the hex ObjectId string timestamp', () => {
      // 0x61234567 seconds since the epoch.
      const doc = { _id: ID_1 }
      assert.equal(migration.getCreatedAtMs(doc), parseInt('61234567', 16) * 1000)
    })

    it('should return null when no creation time can be resolved', () => {
      assert.isNull(migration.getCreatedAtMs({}))
      assert.isNull(migration.getCreatedAtMs({ _id: 'not-an-object-id' }))
      assert.isNull(migration.getCreatedAtMs({ createdAt: 'not-a-date' }))
    })
  })

  describe('#getPinnedScore', () => {
    it('should rank dataPinned above validClaim above neither', () => {
      assert.equal(migration.getPinnedScore({ dataPinned: true, validClaim: true }), 2)
      assert.equal(migration.getPinnedScore({ dataPinned: true }), 2)
      assert.equal(migration.getPinnedScore({ validClaim: true }), 1)
      assert.equal(migration.getPinnedScore({ dataPinned: false, validClaim: false }), 0)
      assert.equal(migration.getPinnedScore({}), 0)
    })

    it('should only treat an explicit true as pinned', () => {
      assert.isFalse(migration.isPinnedRecord({ dataPinned: 'true' }))
      assert.isFalse(migration.isPinnedRecord({ validClaim: null }))
      assert.isTrue(migration.isPinnedRecord({ validClaim: true }))
    })
  })

  describe('#chooseKeeper', () => {
    it('should keep the earliest createdAt even when a later record is pinned', () => {
      const oldest = { _id: ID_1, createdAt: 1000, dataPinned: false, validClaim: false }
      const newer = { _id: ID_2, createdAt: 2000, dataPinned: true, validClaim: true }
      assert.strictEqual(migration.chooseKeeper([newer, oldest]), oldest)
    })

    it('should prefer the pinned record when creation times tie', () => {
      const unpinned = { _id: ID_1, createdAt: 1000 }
      const pinned = { _id: ID_2, createdAt: 1000, dataPinned: true }
      assert.strictEqual(migration.chooseKeeper([unpinned, pinned]), pinned)
    })

    it('should prefer dataPinned over validClaim when creation times tie', () => {
      const validOnly = { _id: ID_1, createdAt: 1000, validClaim: true }
      const dataPinned = { _id: ID_2, createdAt: 1000, dataPinned: true }
      assert.strictEqual(migration.chooseKeeper([validOnly, dataPinned]), dataPinned)
    })

    it('should break a full tie deterministically by _id, whatever the input order', () => {
      const first = { _id: ID_1, createdAt: 1000 }
      const second = { _id: ID_2, createdAt: 1000 }
      assert.strictEqual(migration.chooseKeeper([second, first]), first)
      assert.strictEqual(migration.chooseKeeper([first, second]), first)
    })

    it('should put an undated record last so it never displaces a dated one', () => {
      const undated = { _id: ID_1, dataPinned: true }
      const dated = { _id: ID_2, recordTime: 5000 }
      assert.strictEqual(migration.chooseKeeper([undated, dated]), dated)
    })

    it('should return null for an empty group', () => {
      assert.isNull(migration.chooseKeeper([]))
    })
  })

  describe('#planDedupe', () => {
    it('should be a no-op when there are no duplicate txids', () => {
      const pins = [
        { _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a' },
        { _id: ID_2, proofOfBurnTxid: TXID_B, cid: 'cid-b' }
      ]
      const plan = migration.planDedupe(pins)
      assert.equal(plan.scanned, 2)
      assert.lengthOf(plan.groups, 0)
      assert.lengthOf(plan.deletes, 0)
      assert.lengthOf(plan.pinnedDeletes, 0)
    })

    it('should group by txid case-insensitively', () => {
      const keeper = { _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a', createdAt: 1000 }
      const dup = { _id: ID_2, proofOfBurnTxid: TXID_A_UPPER, cid: 'cid-b', createdAt: 2000 }
      const plan = migration.planDedupe([keeper, dup])

      assert.lengthOf(plan.groups, 1)
      assert.equal(plan.groups[0].txid, TXID_A)
      assert.strictEqual(plan.groups[0].keeper, keeper)
      assert.deepEqual(plan.groups[0].deletes, [dup])
      assert.deepEqual(plan.deletes, [dup])
      assert.equal(plan.groups[0].distinctCids, 2)
    })

    it('should count repeated CIDs separately from distinct CIDs', () => {
      const pins = [
        { _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, proofOfBurnTxid: TXID_A, cid: 'cid-a', createdAt: 2000 }
      ]
      const plan = migration.planDedupe(pins)
      assert.equal(plan.groups[0].docs.length, 2)
      assert.equal(plan.groups[0].distinctCids, 1)
    })

    it('should ignore records with no payment txid instead of deleting them', () => {
      const pins = [
        { _id: ID_1, cid: 'cid-a' },
        { _id: ID_2, proofOfBurnTxid: null, cid: 'cid-b' },
        { _id: ID_3, proofOfBurnTxid: TXID_A, cid: 'cid-c', createdAt: 1000 },
        { _id: ID_4, proofOfBurnTxid: TXID_A, cid: 'cid-d', createdAt: 2000 }
      ]
      const plan = migration.planDedupe(pins)

      assert.equal(plan.scanned, 4)
      assert.lengthOf(plan.skipped, 2)
      assert.deepEqual(plan.skipped.map(pin => pin._id), [ID_1, ID_2])
      assert.deepEqual(plan.deletes.map(pin => pin._id), [ID_4])
    })

    it('should record pinned records that would be deleted', () => {
      const pins = [
        { _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a', createdAt: 1000, dataPinned: false },
        { _id: ID_2, proofOfBurnTxid: TXID_A, cid: 'cid-b', createdAt: 2000, dataPinned: true }
      ]
      const plan = migration.planDedupe(pins)

      assert.deepEqual(plan.groups[0].pinnedDeletes.map(pin => pin._id), [ID_2])
      assert.deepEqual(plan.pinnedDeletes.map(pin => pin._id), [ID_2])
    })

    it('should not mutate the input array', () => {
      const pins = [
        { _id: ID_2, proofOfBurnTxid: TXID_A, cid: 'cid-b', createdAt: 2000 },
        { _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a', createdAt: 1000 }
      ]
      migration.planDedupe(pins)
      assert.deepEqual(pins.map(pin => pin._id), [ID_2, ID_1])
    })

    it('should return a stable group order', () => {
      const pins = [
        { _id: ID_1, proofOfBurnTxid: TXID_B, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, proofOfBurnTxid: TXID_B, cid: 'cid-b', createdAt: 2000 },
        { _id: ID_3, proofOfBurnTxid: TXID_A, cid: 'cid-c', createdAt: 1000 },
        { _id: ID_4, proofOfBurnTxid: TXID_A, cid: 'cid-d', createdAt: 2000 }
      ]
      const plan = migration.planDedupe(pins)
      assert.deepEqual(plan.groups.map(group => group.txid), [TXID_A, TXID_B])
    })
  })

  describe('#describeDoc / #redactUri', () => {
    it('should describe a record with its id, cid, time and flags', () => {
      const doc = {
        _id: ID_1,
        cid: 'cid-a',
        createdAt: 0,
        dataPinned: true,
        validClaim: false,
        proofOfBurnTxid: TXID_A
      }
      const text = migration.describeDoc(doc)
      assert.include(text, `_id=${ID_1}`)
      assert.include(text, 'cid=cid-a')
      assert.include(text, new Date(0).toISOString())
      assert.include(text, 'dataPinned=true')
      assert.include(text, 'validClaim=false')
    })

    it('should omit flags that are not present and mark an unknown createdAt', () => {
      const text = migration.describeDoc({ _id: 'legacy-record-id', cid: 'cid-b' })
      assert.include(text, 'createdAt=unknown')
      assert.notInclude(text, 'dataPinned')
      assert.notInclude(text, 'validClaim')
    })

    it('should redact credentials in a connection string', () => {
      assert.equal(
        migration.redactUri('mongodb://user:secret@localhost:27017/db'),
        'mongodb://***:***@localhost:27017/db'
      )
      assert.equal(
        migration.redactUri('mongodb://localhost:27017/db'),
        'mongodb://localhost:27017/db'
      )
    })
  })

  describe('#parseArgs', () => {
    it('should default to a dry run', () => {
      const args = migration.parseArgs([])
      assert.isFalse(args.apply)
      assert.isFalse(args.help)
      assert.isFalse(args.confirmProd)
    })

    it('should parse --apply and --confirm-prod', () => {
      const args = migration.parseArgs(['--apply', '--confirm-prod'])
      assert.isTrue(args.apply)
      assert.isTrue(args.confirmProd)
    })

    it('should parse --dburi and --collection values', () => {
      const args = migration.parseArgs(['--dburi', 'mongodb://localhost/x', '--collection', 'pins_old'])
      assert.equal(args.dburi, 'mongodb://localhost/x')
      assert.equal(args.collection, 'pins_old')
    })

    it('should parse --help', () => {
      assert.isTrue(migration.parseArgs(['--help']).help)
    })

    it('should throw on an unknown flag', () => {
      assert.throws(() => migration.parseArgs(['--dry-run']), /Unknown argument/)
    })

    it('should throw when a flag value is missing', () => {
      assert.throws(() => migration.parseArgs(['--dburi']), /requires a value/)
      assert.throws(() => migration.parseArgs(['--collection', '--apply']), /requires a value/)
    })
  })

  describe('#resolveDbTarget', () => {
    const serviceConfig = { database: 'mongodb://localhost:27017/ipfs-file-pin-dev', env: 'dev' }

    it('should refuse when SVC_ENV is not set', () => {
      assert.throws(
        () => migration.resolveDbTarget({ processEnv: {}, config: serviceConfig, args: {} }),
        /SVC_ENV must be set explicitly/
      )
    })

    it('should refuse SVC_ENV=production, which silently resolves to the dev config', () => {
      assert.throws(
        () => migration.resolveDbTarget({ processEnv: { SVC_ENV: 'production' }, config: serviceConfig, args: {} }),
        /SVC_ENV=prod/
      )
    })

    it('should refuse an unknown SVC_ENV', () => {
      assert.throws(
        () => migration.resolveDbTarget({ processEnv: { SVC_ENV: 'staging' }, config: serviceConfig, args: {} }),
        /SVC_ENV must be set explicitly/
      )
    })

    it('should resolve the development database from config', () => {
      const target = migration.resolveDbTarget({
        processEnv: { SVC_ENV: 'development' },
        config: serviceConfig,
        args: {}
      })
      assert.equal(target.env, 'development')
      assert.equal(target.dbUri, serviceConfig.database)
      assert.equal(target.collectionName, 'pins')
    })

    it('should honour --dburi over the configured database', () => {
      const target = migration.resolveDbTarget({
        processEnv: { SVC_ENV: 'test' },
        config: { database: 'mongodb://localhost:27017/ipfs-file-pin-test' },
        args: { dburi: 'mongodb://localhost:27017/scratch' }
      })
      assert.equal(target.dbUri, 'mongodb://localhost:27017/scratch')
    })

    it('should honour --collection', () => {
      const target = migration.resolveDbTarget({
        processEnv: { SVC_ENV: 'test' },
        config: serviceConfig,
        args: { collection: 'pins_backup' }
      })
      assert.equal(target.collectionName, 'pins_backup')
    })

    it('should resolve production from an explicit DBURL', () => {
      const target = migration.resolveDbTarget({
        processEnv: { SVC_ENV: 'prod', DBURL: 'mongodb://prod-host:5556/ipfs-file-pin-prod' },
        config: { database: 'mongodb://prod-host:5556/ipfs-file-pin-prod' },
        args: {}
      })
      assert.equal(target.env, 'prod')
      assert.equal(target.dbUri, 'mongodb://prod-host:5556/ipfs-file-pin-prod')
    })

    it('should refuse the production fallback connection string', () => {
      assert.throws(
        () => migration.resolveDbTarget({
          processEnv: { SVC_ENV: 'prod' },
          config: { database: 'mongodb://172.17.0.1:5556/ipfs-file-pin-prod' },
          args: {}
        }),
        /Refusing to use the production fallback/
      )
    })

    it('should refuse a non-mongodb URI', () => {
      assert.throws(
        () => migration.resolveDbTarget({
          processEnv: { SVC_ENV: 'test' },
          config: { database: 'http://localhost:27017/test' },
          args: {}
        }),
        /not a mongodb:\/\//
      )
    })

    it('should refuse an unsafe collection name', () => {
      assert.throws(
        () => migration.resolveDbTarget({
          processEnv: { SVC_ENV: 'test' },
          config: serviceConfig,
          args: { collection: 'pins; db.dropDatabase()' }
        }),
        /Invalid collection name/
      )
    })
  })

  describe('#assertApplyAllowed', () => {
    it('should refuse to write to production without --confirm-prod', () => {
      assert.throws(
        () => migration.assertApplyAllowed({ target: { env: 'prod' }, args: { apply: true } }),
        /--confirm-prod/
      )
    })

    it('should allow production when --confirm-prod is given', () => {
      assert.doesNotThrow(
        () => migration.assertApplyAllowed({ target: { env: 'prod' }, args: { apply: true, confirmProd: true } })
      )
    })

    it('should allow non-production targets', () => {
      assert.doesNotThrow(
        () => migration.assertApplyAllowed({ target: { env: 'test' }, args: { apply: true } })
      )
    })
  })

  describe('#assertPlanIsSafeToApply', () => {
    it('should pass when skipped records simply have no txid', () => {
      const plan = migration.planDedupe([
        { _id: ID_1, cid: 'cid-a' },
        { _id: ID_2, cid: 'cid-b', proofOfBurnTxid: null }
      ])
      assert.doesNotThrow(() => migration.assertPlanIsSafeToApply(plan))
    })

    it('should refuse when a blank-string txid would collide in the unique index', () => {
      const plan = migration.planDedupe([
        { _id: ID_1, cid: 'cid-a', proofOfBurnTxid: '' },
        { _id: ID_2, cid: 'cid-b', proofOfBurnTxid: '   ' }
      ])
      assert.throws(() => migration.assertPlanIsSafeToApply(plan), /blank proofOfBurnTxid/)
    })
  })

  describe('#buildUniqueIndexSpec', () => {
    it('should declare a unique, case-insensitive, partial index', () => {
      const spec = migration.buildUniqueIndexSpec()
      assert.deepEqual(spec.key, { proofOfBurnTxid: 1 })
      assert.isTrue(spec.options.unique)
      assert.equal(spec.options.name, 'proofOfBurnTxid_unique_ci')
      assert.deepEqual(spec.options.collation, { locale: 'en', strength: 2 })
      assert.deepEqual(spec.options.partialFilterExpression, { proofOfBurnTxid: { $type: 'string' } })
    })

    it('should not be declared in the app schema (migration-only index)', async () => {
      // Importing the model must not register a unique index on
      // proofOfBurnTxid: mongoose autoIndex on a dirty DB would break startup.
      const { default: Pins } = await import('../../../src/adapters/localdb/models/pins.js')
      const indexes = Pins.schema.indexes()
      const txidIndexes = indexes.filter(([fields]) => fields && fields.proofOfBurnTxid !== undefined)
      assert.lengthOf(txidIndexes, 0)
      assert.equal(migration.DEFAULT_COLLECTION_NAME, Pins.collection.name)
    })
  })

  describe('#describeIndexState / #ensureUniqueIndex', () => {
    const compatibleIndex = {
      name: 'proofOfBurnTxid_unique_ci',
      key: { proofOfBurnTxid: 1 },
      unique: true,
      collation: { locale: 'en', strength: 2 },
      partialFilterExpression: { proofOfBurnTxid: { $type: 'string' } }
    }

    it('should report a missing index', async () => {
      const collection = makeFakeCollection({ indexes: [{ name: '_id_', key: { _id: 1 } }] })
      const state = await migration.describeIndexState({ collection })
      assert.isFalse(state.present)
      assert.isFalse(state.compatible)
      assert.lengthOf(state.conflicts, 0)
      assert.include(state.summary, 'missing')
    })

    it('should recognise the compatible index', async () => {
      const collection = makeFakeCollection({ indexes: [compatibleIndex] })
      const state = await migration.describeIndexState({ collection })
      assert.isTrue(state.present)
      assert.isTrue(state.compatible)
      assert.include(state.summary, 'already present')
    })

    it('should treat a non-unique index on the same key as a conflict', async () => {
      const collection = makeFakeCollection({
        indexes: [{ name: 'proofOfBurnTxid_1', key: { proofOfBurnTxid: 1 } }]
      })
      const state = await migration.describeIndexState({ collection })
      assert.isFalse(state.compatible)
      assert.lengthOf(state.conflicts, 1)
      assert.include(state.summary, 'BLOCKED')
    })

    it('should treat a unique index without the CI collation as a conflict', async () => {
      const collection = makeFakeCollection({
        indexes: [{ name: 'old_unique', key: { proofOfBurnTxid: 1 }, unique: true }]
      })
      const state = await migration.describeIndexState({ collection })
      assert.isFalse(state.compatible)
      assert.lengthOf(state.conflicts, 1)
    })

    it('should treat a missing namespace as "no indexes"', async () => {
      const err = new Error('ns not found')
      err.code = 26
      const collection = makeFakeCollection({ indexError: err })
      const state = await migration.describeIndexState({ collection })
      assert.isFalse(state.present)
      assert.include(state.summary, 'missing')
    })

    it('should rethrow an unexpected index-listing error', async () => {
      const collection = makeFakeCollection({ indexError: new Error('boom') })
      try {
        await migration.describeIndexState({ collection })
        assert.fail('should have thrown')
      } catch (err) {
        assert.equal(err.message, 'boom')
      }
    })

    it('should create the index with the exact spec when it is missing', async () => {
      const collection = makeFakeCollection({ indexes: [] })
      const log = sandbox.stub()
      const result = await migration.ensureUniqueIndex({ collection, log })

      assert.isTrue(result.created)
      const createCalls = collection.calls.filter(call => call.op === 'createIndex')
      assert.lengthOf(createCalls, 1)
      assert.deepEqual(createCalls[0].key, { proofOfBurnTxid: 1 })
      assert.deepEqual(createCalls[0].options, migration.buildUniqueIndexSpec().options)
      assert.match(log.firstCall.args[0], /Created case-insensitive unique index/)
    })

    it('should be idempotent when the index already exists', async () => {
      const collection = makeFakeCollection({ indexes: [compatibleIndex] })
      const result = await migration.ensureUniqueIndex({ collection, log: sandbox.stub() })
      assert.isFalse(result.created)
      assert.isUndefined(collection.calls.find(call => call.op === 'createIndex'))
    })

    it('should refuse to drop an index it did not create', async () => {
      const collection = makeFakeCollection({
        indexes: [{ name: 'proofOfBurnTxid_1', key: { proofOfBurnTxid: 1 } }]
      })
      try {
        await migration.ensureUniqueIndex({ collection, log: sandbox.stub() })
        assert.fail('should have thrown')
      } catch (err) {
        assert.match(err.message, /drop it manually/)
      }
      assert.isUndefined(collection.calls.find(call => call.op === 'createIndex'))
    })
  })

  describe('#applyDedupe', () => {
    it('should delete the doomed records and then create the index', async () => {
      const pins = [
        { _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, proofOfBurnTxid: TXID_A, cid: 'cid-b', createdAt: 2000 },
        { _id: ID_3, proofOfBurnTxid: TXID_A, cid: 'cid-c', createdAt: 3000 }
      ]
      const plan = migration.planDedupe(pins)
      const collection = makeFakeCollection({ indexes: [] })
      const log = sandbox.stub()

      const result = await migration.applyDedupe({ collection, plan, log })

      assert.deepEqual(
        collection.calls.filter(call => call.op === 'deleteOne').map(call => String(call.query._id)),
        [ID_2, ID_3]
      )
      assert.lengthOf(result.deleted, 2)
      assert.equal(result.deleted[0].txid, TXID_A)
      assert.isTrue(result.index.created)
      // Index creation must come AFTER the deletes: a unique index on a dirty
      // collection is exactly what this migration exists to avoid.
      assert.equal(collection.calls[collection.calls.length - 1].op, 'createIndex')
      assert.isAbove(ops(collection).lastIndexOf('createIndex'), ops(collection).lastIndexOf('deleteOne'))
    })

    it('should log every deletion with its _id and txid', async () => {
      const pins = [
        { _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, proofOfBurnTxid: TXID_A, cid: 'cid-b', createdAt: 2000 }
      ]
      const collection = makeFakeCollection({ indexes: [] })
      const log = sandbox.stub()

      await migration.applyDedupe({ collection, plan: migration.planDedupe(pins), log })

      const deleteLog = log.getCalls().map(call => call.args[0]).find(line => line.startsWith('deleted _id='))
      assert.include(deleteLog, `_id=${ID_2}`)
      assert.include(deleteLog, `txid=${TXID_A}`)
      assert.include(deleteLog, 'cid=cid-b')
      assert.include(deleteLog, 'deletedCount=1')
    })

    it('should still create the index when there is nothing to dedupe', async () => {
      const pins = [{ _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a' }]
      const collection = makeFakeCollection({ indexes: [] })
      const result = await migration.applyDedupe({
        collection,
        plan: migration.planDedupe(pins),
        log: sandbox.stub()
      })

      assert.lengthOf(result.deleted, 0)
      assert.isTrue(result.index.created)
      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne'))
    })

    it('should tolerate a driver that returns no deleteOne result', async () => {
      const collection = makeFakeCollection({ indexes: [] })
      collection.deleteOne = async (query) => {
        collection.calls.push({ op: 'deleteOne', query })
        return undefined
      }
      const plan = migration.planDedupe([
        { _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, proofOfBurnTxid: TXID_A, cid: 'cid-b', createdAt: 2000 }
      ])
      const result = await migration.applyDedupe({ collection, plan, log: sandbox.stub() })
      assert.isNull(result.deleted[0].deletedCount)
    })
  })

  describe('#formatReport', () => {
    const target = {
      env: 'test',
      dbUri: 'mongodb://user:secret@localhost:27017/ipfs-file-pin-test',
      collectionName: 'pins'
    }

    function makePlan () {
      return migration.planDedupe([
        { _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a', createdAt: 1000, dataPinned: true },
        { _id: ID_2, proofOfBurnTxid: TXID_A_UPPER, cid: 'cid-b', createdAt: 2000, dataPinned: false }
      ])
    }

    it('should describe mode, target, counts and every duplicate group', () => {
      const report = migration.formatReport({
        plan: makePlan(),
        target,
        mode: 'dry-run',
        indexState: { summary: 'missing' }
      })

      assert.include(report, 'read-only: no writes')
      assert.include(report, 'Environment: test')
      assert.include(report, 'Collection: pins')
      assert.notInclude(report, 'secret')
      assert.include(report, 'Pin records scanned: 2')
      assert.include(report, 'Payment txids with duplicates: 1')
      assert.include(report, 'Records to delete: 1')
      assert.include(report, TXID_A)
      assert.include(report, 'cid-a')
      assert.include(report, 'cid-b')
      assert.include(report, 'KEEP:')
      assert.include(report, 'DELETE:')
      assert.include(report, 'distinct CIDs: 2')
    })

    it('should warn when a pinned record would be deleted', () => {
      const plan = migration.planDedupe([
        { _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a', createdAt: 1000, dataPinned: false },
        { _id: ID_2, proofOfBurnTxid: TXID_A, cid: 'cid-b', createdAt: 2000, dataPinned: true }
      ])
      const report = migration.formatReport({ plan, target, mode: 'apply' })
      assert.include(report, 'WRITES ENABLED')
      assert.include(report, 'WARNING')
      assert.include(report, 'dataPinned')
    })

    it('should say so when there is nothing to dedupe', () => {
      const report = migration.formatReport({
        plan: migration.planDedupe([{ _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a' }]),
        target,
        mode: 'dry-run'
      })
      assert.include(report, 'No duplicate payment txids found')
    })
  })

  describe('#main', () => {
    const testConfig = { database: 'mongodb://localhost:27017/ipfs-file-pin-test', env: 'test' }

    function makeDeps ({ pins, indexes = [], processEnv = {} } = {}) {
      const collection = makeFakeCollection({ pins, indexes })
      const db = { collection: sandbox.stub().returns(collection) }
      return {
        collection,
        db,
        deps: {
          processEnv,
          config: testConfig,
          connect: sandbox.stub().resolves(db),
          disconnect: sandbox.stub().resolves(),
          log: sandbox.stub()
        }
      }
    }

    function makePins () {
      return [
        { _id: ID_1, proofOfBurnTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, proofOfBurnTxid: TXID_A, cid: 'cid-b', createdAt: 2000 },
        { _id: ID_3, proofOfBurnTxid: TXID_B, cid: 'cid-c', createdAt: 1000 }
      ]
    }

    it('should only report in the default dry run mode', async () => {
      const { collection, deps } = makeDeps({
        pins: makePins(),
        processEnv: { SVC_ENV: 'test' }
      })

      const result = await migration.main([], deps)

      assert.equal(result.mode, 'dry-run')
      assert.lengthOf(result.plan.groups, 1)
      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne'))
      assert.isUndefined(collection.calls.find(call => call.op === 'createIndex'))
      assert.isTrue(deps.disconnect.calledOnce)
      const output = deps.log.getCalls().map(call => call.args[0]).join('\n')
      assert.include(output, 'Dry run: no writes were made')
      assert.include(output, TXID_A)
    })

    it('should dedupe and create the index with --apply', async () => {
      const { collection, db, deps } = makeDeps({
        pins: makePins(),
        processEnv: { SVC_ENV: 'test' }
      })

      const result = await migration.main(['--apply'], deps)

      assert.equal(result.mode, 'apply')
      assert.lengthOf(result.applied.deleted, 1)
      assert.equal(String(result.applied.deleted[0]._id), ID_2)
      assert.isTrue(result.applied.index.created)
      assert.isTrue(deps.disconnect.calledOnce)
      assert.equal(db.collection.firstCall.args[0], 'pins')
      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne' && String(call.query._id) === ID_3))
    })

    it('should pass the resolved connection string to connect', async () => {
      const { deps } = makeDeps({ pins: [], processEnv: { SVC_ENV: 'test' } })
      await migration.main([], deps)
      assert.equal(deps.connect.firstCall.args[0], testConfig.database)
    })

    it('should refuse to connect when SVC_ENV is missing', async () => {
      const { deps } = makeDeps({ pins: [], processEnv: {} })
      try {
        await migration.main([], deps)
        assert.fail('should have thrown')
      } catch (err) {
        assert.match(err.message, /SVC_ENV must be set explicitly/)
      }
      assert.isTrue(deps.connect.notCalled)
    })

    it('should refuse to write to production without --confirm-prod, before connecting', async () => {
      const { deps } = makeDeps({
        pins: makePins(),
        processEnv: { SVC_ENV: 'prod', DBURL: 'mongodb://prod:5556/db' }
      })
      deps.config = { database: 'mongodb://prod:5556/db', env: 'prod' }

      try {
        await migration.main(['--apply'], deps)
        assert.fail('should have thrown')
      } catch (err) {
        assert.match(err.message, /--confirm-prod/)
      }
      assert.isTrue(deps.connect.notCalled)
    })

    it('should refuse to apply when a blank txid would break the unique index', async () => {
      const pins = [
        { _id: ID_1, proofOfBurnTxid: '', cid: 'cid-a' },
        { _id: ID_2, proofOfBurnTxid: ' ', cid: 'cid-b' },
        { _id: ID_3, proofOfBurnTxid: TXID_A, cid: 'cid-c', createdAt: 1000 },
        { _id: ID_4, proofOfBurnTxid: TXID_A, cid: 'cid-d', createdAt: 2000 }
      ]
      const { collection, deps } = makeDeps({ pins, processEnv: { SVC_ENV: 'test' } })

      try {
        await migration.main(['--apply'], deps)
        assert.fail('should have thrown')
      } catch (err) {
        assert.match(err.message, /blank proofOfBurnTxid/)
      }
      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne'))
      assert.isTrue(deps.disconnect.calledOnce)
    })

    it('should print usage and not connect for --help', async () => {
      const { deps } = makeDeps({ pins: [], processEnv: {} })
      const result = await migration.main(['--help'], deps)
      assert.equal(result.mode, 'help')
      assert.isTrue(deps.connect.notCalled)
      assert.include(deps.log.firstCall.args[0], 'Usage:')
    })
  })
})
