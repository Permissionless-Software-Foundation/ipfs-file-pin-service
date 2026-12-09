/*
  Unit tests for scripts/dedupe-claim-txid.js

  These tests cover the reconciliation policy (which record survives), the
  dry-run/apply safety model, and the unique-index definition. Nothing here
  touches MongoDB: the collection is a stub.

  This is the claim-side companion to test/unit/scripts/dedupe-proof-of-burn.unit.js
  (the F9 payment migration): same model, same safety model, different grouping
  field and index name (`claimTxid_unique_ci`).

  The KEEP policy is deliberately NOT the F9 one. F9 duplicates are DIFFERENT
  claims for one payment, so earliest-wins is right there. Claim-txid
  duplicates are the SAME claim in different states, so earliest-wins would
  keep `pending` and delete `pinned` - a receipt that silently downgrades while
  the chain still shows a real claim. Strongest-evidence-first is locked below;
  the regression test for the inversion is "should keep a newer pinned row over
  an older pending row (same claim)".
*/

import { assert } from 'chai'
import sinon from 'sinon'

import * as migration from '../../../scripts/dedupe-claim-txid.js'
import { derivePinStatus, PIN_STATUS } from '../../../src/entities/pin-status.js'

const TXID_A = 'aa'.repeat(32)
const TXID_A_UPPER = TXID_A.toUpperCase()
const TXID_B = 'bb'.repeat(32)

const ID_1 = '6123456789abcdef01234567'
const ID_2 = '6123456789abcdef01234568'
const ID_3 = '6123456789abcdef01234569'
const ID_4 = '6123456789abcdef01234570'

const TXID_MALFORMED = 'deadbeef'

function duplicateKeyError (code = 11000) {
  const err = new Error(`E11000 duplicate key error collection: pins index: ${migration.UNIQUE_INDEX_NAME}`)
  err.code = code
  err.codeName = 'DuplicateKey'
  return err
}

// Stub for a MongoDB collection. Only the four calls the migration makes are
// implemented, and every call is recorded so ordering can be asserted. The
// pins array is mutable so a test can model a live write landing in the gap
// between the dedupe and the index build.
function makeFakeCollection ({
  pins = [],
  indexes = [],
  indexError = null,
  createIndexErrors = [],
  onCreateIndex = null
} = {}) {
  const calls = []
  let currentPins = pins
  let createIndexCalls = 0

  return {
    calls,
    get pins () { return currentPins },
    set pins (value) { currentPins = value },
    async find (filter, options) {
      calls.push({ op: 'find', filter, options })
      return { async toArray () { return currentPins } }
    },
    async deleteOne (query) {
      calls.push({ op: 'deleteOne', query })
      currentPins = currentPins.filter(pin => String(pin._id) !== String(query._id))
      return { deletedCount: 1 }
    },
    async indexes () {
      calls.push({ op: 'indexes' })
      if (indexError) throw indexError
      return indexes
    },
    async createIndex (key, options) {
      calls.push({ op: 'createIndex', key, options })
      if (onCreateIndex) await onCreateIndex({ key, options, collection: this })
      const error = createIndexErrors[createIndexCalls]
      createIndexCalls++
      if (error) throw error
      return options.name
    }
  }
}

function ops (collection) {
  return collection.calls.map(call => call.op)
}

describe('#dedupe-claim-txid migration script', () => {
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

  describe('#isValidClaimTxid', () => {
    it('should accept exactly 64 hex characters and reject anything else', () => {
      assert.isTrue(migration.isValidClaimTxid(TXID_A))
      assert.isTrue(migration.isValidClaimTxid(TXID_A_UPPER))
      assert.isFalse(migration.isValidClaimTxid(TXID_A.slice(0, 63)))
      assert.isFalse(migration.isValidClaimTxid('zz'.repeat(32)))
      assert.isFalse(migration.isValidClaimTxid(` ${TXID_A}`))
      assert.isFalse(migration.isValidClaimTxid(null))
      assert.isFalse(migration.isValidClaimTxid(undefined))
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

  describe('#derivePinStatus / #getPinStatusRank', () => {
    // The derivation is shared with the API (src/use-cases/ipfs.js
    // _formatPinByPayment), so the migration cannot disagree with the pin
    // document about what a row is.
    it('should derive the status exactly as the app does', () => {
      assert.equal(derivePinStatus({ validClaim: true, dataPinned: true }), 'pinned')
      assert.equal(derivePinStatus({ validClaim: true, dataPinned: false }), 'awaiting-pin')
      assert.equal(derivePinStatus({ validClaim: null, dataPinned: false }), 'pending')
      assert.equal(derivePinStatus({ validClaim: null, dataPinned: true }), 'pending')
      assert.equal(derivePinStatus({}), 'pending')
      assert.equal(derivePinStatus({ validClaim: false, dataPinned: true }), 'rejected')
      assert.equal(derivePinStatus({ validClaim: false, dataPinned: false }), 'rejected')
      assert.equal(derivePinStatus(null), 'pending')
      assert.equal(derivePinStatus(undefined), 'pending')
    })

    it('should treat a legacy { dataPinned: true } row with NO validClaim key as pending', () => {
      // The API treats a missing validClaim as "validation has not finished".
      // Pending is therefore the defined state, not pinned: the migration must
      // not silently upgrade an unvalidated legacy row.
      const legacy = { dataPinned: true }
      assert.equal(derivePinStatus(legacy), PIN_STATUS.PENDING)
      assert.equal(migration.getPinStatusRank(legacy), migration.PIN_STATUS_RANK[PIN_STATUS.PENDING])
      assert.isBelow(
        migration.getPinStatusRank(legacy),
        migration.PIN_STATUS_RANK[PIN_STATUS.PINNED]
      )
    })

    it('should NOT trust a stored pinStatus key', () => {
      // Derive from dataPinned/validClaim only. A stale or hand-edited
      // pinStatus must not change the public document or the keeper choice.
      assert.equal(derivePinStatus({ pinStatus: PIN_STATUS.PENDING, dataPinned: true }), PIN_STATUS.PENDING)
      assert.equal(derivePinStatus({ pinStatus: PIN_STATUS.PINNED, dataPinned: false, validClaim: null }), PIN_STATUS.PENDING)
      assert.equal(derivePinStatus({ pinStatus: PIN_STATUS.PENDING, dataPinned: true, validClaim: true }), PIN_STATUS.PINNED)
      assert.equal(derivePinStatus({ pinStatus: PIN_STATUS.REJECTED, dataPinned: false, validClaim: true }), PIN_STATUS.AWAITING_PIN)
    })

    it('should derive pending when validClaim is absent and dataPinned is false', () => {
      assert.equal(derivePinStatus({ dataPinned: false }), PIN_STATUS.PENDING)
      assert.equal(derivePinStatus({ dataPinned: false, validClaim: undefined }), PIN_STATUS.PENDING)
    })

    it('should not let an unvalidated legacy pinned row outrank a validated pinned row', () => {
      // Same dataPinned:true, but the legacy row has no validClaim, so it
      // derives pending and loses to a validated pinned row even when newer.
      const legacy = { _id: ID_1, recordTime: 2000, dataPinned: true }
      const validated = { _id: ID_2, recordTime: 1000, dataPinned: true, validClaim: true }

      assert.equal(derivePinStatus(legacy), PIN_STATUS.PENDING)
      assert.strictEqual(migration.chooseKeeper([legacy, validated]), validated)
    })

    it('should rank pinned > awaiting-pin > pending > rejected', () => {
      assert.deepEqual(
        [
          { validClaim: true, dataPinned: true },
          { validClaim: true, dataPinned: false },
          { validClaim: null, dataPinned: false },
          { validClaim: false, dataPinned: false }
        ].map(migration.getPinStatusRank),
        [3, 2, 1, 0]
      )
    })

    it('should carry a rank for every status the app can report', () => {
      for (const status of Object.values(PIN_STATUS)) {
        assert.isNumber(migration.PIN_STATUS_RANK[status])
      }
    })
  })

  describe('#chooseKeeper', () => {
    // THE regression Block called out: earliest-first would have kept the
    // pending row and deleted the pinned one.
    it('should keep a newer pinned row over an older pending row (same claim)', () => {
      const pending = { _id: ID_1, recordTime: 1000, dataPinned: false, validClaim: null }
      const pinned = { _id: ID_2, recordTime: 2000, dataPinned: true, validClaim: true }
      assert.strictEqual(migration.chooseKeeper([pending, pinned]), pinned)
      assert.strictEqual(migration.chooseKeeper([pinned, pending]), pinned)
    })

    // The mirror of the inversion: evidence beats recency in BOTH directions.
    // If this fails, the policy secretly ranks by date instead of evidence.
    it('should keep an older pinned row over a newer pending row (same claim)', () => {
      const pinned = { _id: ID_1, recordTime: 1000, dataPinned: true, validClaim: true }
      const pending = { _id: ID_2, recordTime: 2000, dataPinned: false, validClaim: null }
      assert.strictEqual(migration.chooseKeeper([pinned, pending]), pinned)
      assert.strictEqual(migration.chooseKeeper([pending, pinned]), pinned)
    })

    it('should rank pinned above awaiting-pin above pending above rejected', () => {
      const rejected = { _id: ID_1, recordTime: 1000, dataPinned: false, validClaim: false }
      const pending = { _id: ID_2, recordTime: 2000, dataPinned: false, validClaim: null }
      const awaiting = { _id: ID_3, recordTime: 3000, dataPinned: false, validClaim: true }
      const pinned = { _id: ID_4, recordTime: 4000, dataPinned: true, validClaim: true }

      assert.strictEqual(migration.chooseKeeper([pinned, awaiting, pending, rejected]), pinned)
      assert.strictEqual(migration.chooseKeeper([rejected, pending, awaiting]), awaiting)
      assert.strictEqual(migration.chooseKeeper([rejected, pending]), pending)
      assert.strictEqual(migration.chooseKeeper([rejected]), rejected)
    })

    it('should prefer validClaim: true at the same pinStatus (legacy non-boolean values)', () => {
      // For well-formed rows rule 1 already separates true from false: the
      // derived status carries the value. Rule 2 exists for legacy rows whose
      // validClaim is truthy but not a real `true` ('true', 1, ...), so they
      // derive the same status as a validated row.
      const legacyTruthy = { _id: ID_1, recordTime: 1000, dataPinned: true, validClaim: 'true' }
      const validated = { _id: ID_2, recordTime: 2000, dataPinned: true, validClaim: true }

      assert.equal(derivePinStatus(legacyTruthy), derivePinStatus(validated))
      assert.strictEqual(migration.chooseKeeper([legacyTruthy, validated]), validated)
    })

    it('should break a pinned/pinned tie with the earliest recordTime', () => {
      // _id would pick ID_1 (the newer row); only recordTime keeps ID_2.
      const older = { _id: ID_2, recordTime: 1000, dataPinned: true, validClaim: true, cid: 'cid-a' }
      const newer = { _id: ID_1, recordTime: 2000, dataPinned: true, validClaim: true, cid: 'cid-a' }
      assert.strictEqual(migration.chooseKeeper([newer, older]), older)
    })

    it('should break a full tie deterministically by _id, whatever the input order', () => {
      const first = { _id: ID_1, recordTime: 1000, dataPinned: true, validClaim: true }
      const second = { _id: ID_2, recordTime: 1000, dataPinned: true, validClaim: true }
      assert.strictEqual(migration.chooseKeeper([second, first]), first)
      assert.strictEqual(migration.chooseKeeper([first, second]), first)
    })

    it('should put an undated record last so it never displaces a dated one', () => {
      const undated = { _id: ID_1, dataPinned: true, validClaim: true }
      const dated = { _id: ID_2, recordTime: 5000, dataPinned: true, validClaim: true }
      assert.strictEqual(migration.chooseKeeper([undated, dated]), dated)
    })

    it('should return null for an empty group', () => {
      assert.isNull(migration.chooseKeeper([]))
    })
  })

  describe('#planDedupe', () => {
    it('should be a no-op when there are no duplicate txids', () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a' },
        { _id: ID_2, claimTxid: TXID_B, cid: 'cid-b' }
      ]
      const plan = migration.planDedupe(pins)
      assert.equal(plan.scanned, 2)
      assert.lengthOf(plan.groups, 0)
      assert.lengthOf(plan.deletes, 0)
      assert.lengthOf(plan.pinnedDeletes, 0)
    })

    it('should group by txid case-insensitively', () => {
      const keeper = { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000 }
      const dup = { _id: ID_2, claimTxid: TXID_A_UPPER, cid: 'cid-b', createdAt: 2000 }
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
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-a', createdAt: 2000 }
      ]
      const plan = migration.planDedupe(pins)
      assert.equal(plan.groups[0].docs.length, 2)
      assert.equal(plan.groups[0].distinctCids, 1)
    })

    it('should ignore records with no claim txid instead of deleting them', () => {
      const pins = [
        { _id: ID_1, cid: 'cid-a' },
        { _id: ID_2, claimTxid: null, cid: 'cid-b' },
        { _id: ID_3, claimTxid: TXID_A, cid: 'cid-c', createdAt: 1000 },
        { _id: ID_4, claimTxid: TXID_A, cid: 'cid-d', createdAt: 2000 }
      ]
      const plan = migration.planDedupe(pins)

      assert.equal(plan.scanned, 4)
      assert.lengthOf(plan.skipped, 2)
      assert.deepEqual(plan.skipped.map(pin => pin._id), [ID_1, ID_2])
      assert.deepEqual(plan.deletes.map(pin => pin._id), [ID_4])
    })

    it('should record pinned records that would be deleted', () => {
      // Only reachable when a second PINNED row for the same claim txid and the
      // same CID exists: the strongest-evidence policy never drops a pinned row
      // in favour of a weaker one.
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: true, validClaim: true },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-a', recordTime: 2000, dataPinned: true, validClaim: true }
      ]
      const plan = migration.planDedupe(pins)

      assert.deepEqual(plan.groups[0].pinnedDeletes.map(pin => pin._id), [ID_2])
      assert.deepEqual(plan.pinnedDeletes.map(pin => pin._id), [ID_2])
    })

    it('should reject a group whose claimTxid is not 64-hex (no keeper, no deletes, no artifact)', () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_MALFORMED, cid: 'cid-a', recordTime: 1000, dataPinned: true, validClaim: true },
        { _id: ID_2, claimTxid: TXID_MALFORMED, cid: 'cid-b', recordTime: 2000, dataPinned: false, validClaim: null }
      ]
      const plan = migration.planDedupe(pins)

      assert.lengthOf(plan.groups, 1)
      assert.isTrue(plan.groups[0].invalidTxid)
      assert.isNull(plan.groups[0].keeper)
      assert.lengthOf(plan.groups[0].deletes, 0)
      assert.lengthOf(plan.groups[0].audits, 0)
      assert.lengthOf(plan.deletes, 0)
      assert.lengthOf(plan.artifacts, 0)
      assert.lengthOf(plan.findings, 0)
      assert.lengthOf(plan.malformed, 1)
      assert.equal(plan.malformed[0].txid, TXID_MALFORMED)
      assert.deepEqual(plan.malformed[0].ids, [ID_1, ID_2])
      assert.isTrue(plan.malformed[0].duplicate)
    })

    it('should keep the earliest pinned row when two pinned rows share a CID (true duplicate, no finding)', () => {
      // A true duplicate: same claim, same CID, both pinned. This is the one
      // case where a pinned row may be deleted, and it is not an integrity
      // finding because both rows describe the same file.
      const older = { _id: ID_2, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: true, validClaim: true }
      const newer = { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 2000, dataPinned: true, validClaim: true }
      const plan = migration.planDedupe([newer, older])

      assert.lengthOf(plan.findings, 0)
      assert.strictEqual(plan.groups[0].keeper, older)
      assert.deepEqual(plan.deletes.map(doc => doc._id), [ID_1])
      assert.lengthOf(plan.artifacts, 1)
      assert.equal(plan.artifacts[0].claimTxid, TXID_A)
    })

    it('should re-derive an idempotent plan from the current DB state after an interrupted run', () => {
      // A kill between groups leaves group A deduped and group B untouched,
      // with the index not yet built. The re-run must see the CURRENT state:
      // only group B remains, no artifact is produced for the already-clean
      // group A, and group B keeps exactly what a full run on the original
      // snapshot would have kept.
      const groupA = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: false, validClaim: null },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-a', recordTime: 2000, dataPinned: true, validClaim: true }
      ]
      const groupB = [
        { _id: ID_3, claimTxid: TXID_B, cid: 'cid-b', recordTime: 1000, dataPinned: true, validClaim: true },
        { _id: ID_4, claimTxid: TXID_B, cid: 'cid-b', recordTime: 2000, dataPinned: false, validClaim: null }
      ]
      const original = [...groupA, ...groupB]
      const fullPlan = migration.planDedupe(original)
      const originalKeeperB = fullPlan.groups.find(group => group.txid === TXID_B).keeper

      // The interrupted run got as far as deleting group A's loser.
      const mutated = original.filter(pin => pin._id !== ID_1)
      const rerunPlan = migration.planDedupe(mutated)

      assert.lengthOf(rerunPlan.groups, 1)
      assert.equal(rerunPlan.groups[0].txid, TXID_B)
      assert.strictEqual(rerunPlan.groups[0].keeper, originalKeeperB)
      assert.deepEqual(rerunPlan.deletes.map(doc => doc._id), [ID_4])
      // No second artifact for the clean group A: only group B reconciles.
      assert.lengthOf(rerunPlan.artifacts, 1)
      assert.equal(rerunPlan.artifacts[0].claimTxid, TXID_B)

      // Completing the re-run and planning again is a clean no-op.
      const finished = mutated.filter(pin => pin._id !== ID_4)
      const finalPlan = migration.planDedupe(finished)
      assert.lengthOf(finalPlan.groups, 0)
      assert.lengthOf(finalPlan.deletes, 0)
      assert.lengthOf(finalPlan.artifacts, 0)
    })

    it('should keep the pinned row of a same-claim group and audit what it drops', () => {
      const pending = { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: false, validClaim: null }
      const pinned = { _id: ID_2, claimTxid: TXID_A_UPPER, cid: 'cid-a', recordTime: 2000, dataPinned: true, validClaim: true }
      const plan = migration.planDedupe([pending, pinned])

      assert.lengthOf(plan.groups, 1)
      assert.strictEqual(plan.groups[0].keeper, pinned)
      assert.deepEqual(plan.deletes.map(doc => doc._id), [ID_1])
      assert.lengthOf(plan.pinnedDeletes, 0)
      assert.lengthOf(plan.findings, 0)

      assert.lengthOf(plan.artifacts, 1)
      assert.deepEqual(plan.artifacts[0], {
        claimTxid: TXID_A,
        kept: {
          _id: ID_2,
          pinStatus: 'pinned',
          recordTime: 2000,
          cid: 'cid-a',
          validClaim: true,
          dataPinned: true
        },
        dropped: {
          _id: ID_1,
          pinStatus: 'pending',
          recordTime: 1000,
          cid: 'cid-a',
          validClaim: null,
          dataPinned: false
        },
        differingFields: ['pinStatus', 'validClaim', 'dataPinned', 'recordTime']
      })
    })

    it('should treat two pinned rows with different CIDs as a finding, not a duplicate', () => {
      const first = { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: true, validClaim: true }
      const second = { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', recordTime: 2000, dataPinned: true, validClaim: true }
      const plan = migration.planDedupe([first, second])

      assert.lengthOf(plan.findings, 1)
      assert.equal(plan.findings[0].txid, TXID_A)
      assert.deepEqual(plan.findings[0].pinnedIds, [ID_1, ID_2])
      assert.deepEqual(plan.findings[0].cids, ['cid-a', 'cid-b'])

      // No keeper is chosen and nothing is deleted for that group.
      assert.isNull(plan.groups[0].keeper)
      assert.lengthOf(plan.groups[0].deletes, 0)
      assert.lengthOf(plan.groups[0].audits, 0)
      assert.lengthOf(plan.deletes, 0)
      assert.lengthOf(plan.artifacts, 0)
    })

    it('should compare finding CIDs case-insensitively', () => {
      const first = { _id: ID_1, claimTxid: TXID_A, cid: 'CID-A', recordTime: 1000, dataPinned: true, validClaim: true }
      const second = { _id: ID_2, claimTxid: TXID_A, cid: 'cid-a', recordTime: 2000, dataPinned: true, validClaim: true }
      const plan = migration.planDedupe([first, second])

      assert.lengthOf(plan.findings, 0)
      assert.strictEqual(plan.groups[0].keeper, first)
      assert.deepEqual(plan.deletes.map(doc => doc._id), [ID_2])
      assert.deepEqual(plan.artifacts[0].differingFields, ['recordTime'])
    })

    it('should not flag a group with only one pinned row and another CID', () => {
      const pending = { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: false, validClaim: null }
      const pinned = { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', recordTime: 2000, dataPinned: true, validClaim: true }
      const plan = migration.planDedupe([pending, pinned])

      assert.lengthOf(plan.findings, 0)
      assert.strictEqual(plan.groups[0].keeper, pinned)
      assert.deepEqual(plan.artifacts[0].differingFields, ['pinStatus', 'validClaim', 'dataPinned', 'cid', 'recordTime'])
    })

    it('should not mutate the input array', () => {
      const pins = [
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', createdAt: 2000 },
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000 }
      ]
      migration.planDedupe(pins)
      assert.deepEqual(pins.map(pin => pin._id), [ID_2, ID_1])
    })

    it('should return a stable group order', () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_B, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, claimTxid: TXID_B, cid: 'cid-b', createdAt: 2000 },
        { _id: ID_3, claimTxid: TXID_A, cid: 'cid-c', createdAt: 1000 },
        { _id: ID_4, claimTxid: TXID_A, cid: 'cid-d', createdAt: 2000 }
      ]
      const plan = migration.planDedupe(pins)
      assert.deepEqual(plan.groups.map(group => group.txid), [TXID_A, TXID_B])
    })
  })

  describe('#describeDoc / #redactUri', () => {
    it('should describe a record with its id, cid, status, time and flags', () => {
      const doc = {
        _id: ID_1,
        cid: 'cid-a',
        createdAt: 0,
        dataPinned: true,
        validClaim: false,
        claimTxid: TXID_A
      }
      const text = migration.describeDoc(doc)
      assert.include(text, `_id=${ID_1}`)
      assert.include(text, 'cid=cid-a')
      assert.include(text, 'pinStatus=rejected')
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

    it('should parse --audit-log and default it to null', () => {
      assert.isNull(migration.parseArgs([]).auditLog)
      assert.equal(migration.parseArgs(['--audit-log', './audit.jsonl']).auditLog, './audit.jsonl')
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
      assert.throws(() => migration.parseArgs(['--audit-log']), /requires a value/)
    })
  })

  describe('#resolveAuditLogPath', () => {
    it('should default to the documented audit log file', () => {
      assert.equal(migration.resolveAuditLogPath({ args: {} }), migration.DEFAULT_AUDIT_LOG_PATH)
      assert.include(migration.DEFAULT_AUDIT_LOG_PATH, '.jsonl')
    })

    it('should honour --audit-log', () => {
      assert.equal(
        migration.resolveAuditLogPath({ args: { auditLog: '/var/log/claim-audit.jsonl' } }),
        '/var/log/claim-audit.jsonl'
      )
    })

    it('should refuse an empty path', () => {
      assert.throws(() => migration.resolveAuditLogPath({ args: { auditLog: '' } }), /non-empty/)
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
        { _id: ID_2, cid: 'cid-b', claimTxid: null }
      ])
      assert.doesNotThrow(() => migration.assertPlanIsSafeToApply(plan))
    })

    it('should refuse when a blank-string txid would collide in the unique index', () => {
      const plan = migration.planDedupe([
        { _id: ID_1, cid: 'cid-a', claimTxid: '' },
        { _id: ID_2, cid: 'cid-b', claimTxid: '   ' }
      ])
      assert.throws(() => migration.assertPlanIsSafeToApply(plan), /blank claimTxid/)
    })

    it('should refuse when a duplicate group carries a malformed claimTxid', () => {
      const plan = migration.planDedupe([
        { _id: ID_1, cid: 'cid-a', claimTxid: TXID_MALFORMED, recordTime: 1000, dataPinned: true, validClaim: true },
        { _id: ID_2, cid: 'cid-b', claimTxid: TXID_MALFORMED, recordTime: 2000, dataPinned: false, validClaim: null }
      ])
      assert.throws(() => migration.assertPlanIsSafeToApply(plan), /not 64-character hex/)
    })
  })

  describe('#buildUniqueIndexSpec', () => {
    it('should declare a unique, case-insensitive, partial index', () => {
      const spec = migration.buildUniqueIndexSpec()
      assert.deepEqual(spec.key, { claimTxid: 1 })
      assert.isTrue(spec.options.unique)
      assert.equal(spec.options.name, 'claimTxid_unique_ci')
      assert.deepEqual(spec.options.collation, { locale: 'en', strength: 2 })
      assert.deepEqual(spec.options.partialFilterExpression, { claimTxid: { $type: 'string' } })
    })

    it('should not be declared in the app schema (migration-only index)', async () => {
      // Importing the model must not register a unique index on
      // claimTxid: mongoose autoIndex on a dirty DB would break startup.
      const { default: Pins } = await import('../../../src/adapters/localdb/models/pins.js')
      const indexes = Pins.schema.indexes()
      const txidIndexes = indexes.filter(([fields]) => fields && fields.claimTxid !== undefined)
      assert.lengthOf(txidIndexes, 0)
      assert.equal(migration.DEFAULT_COLLECTION_NAME, Pins.collection.name)
    })
  })

  describe('#describeIndexState / #ensureUniqueIndex', () => {
    const compatibleIndex = {
      name: 'claimTxid_unique_ci',
      key: { claimTxid: 1 },
      unique: true,
      collation: { locale: 'en', strength: 2 },
      partialFilterExpression: { claimTxid: { $type: 'string' } }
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
        indexes: [{ name: 'claimTxid_1', key: { claimTxid: 1 } }]
      })
      const state = await migration.describeIndexState({ collection })
      assert.isFalse(state.compatible)
      assert.lengthOf(state.conflicts, 1)
      assert.include(state.summary, 'BLOCKED')
    })

    it('should treat a unique index without the CI collation as a conflict', async () => {
      const collection = makeFakeCollection({
        indexes: [{ name: 'old_unique', key: { claimTxid: 1 }, unique: true }]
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
      assert.deepEqual(createCalls[0].key, { claimTxid: 1 })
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
        indexes: [{ name: 'claimTxid_1', key: { claimTxid: 1 } }]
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

  describe('#isDuplicateKeyError', () => {
    it('should recognise MongoDB duplicate-key codes and codeName', () => {
      assert.isTrue(migration.isDuplicateKeyError(duplicateKeyError(11000)))
      assert.isTrue(migration.isDuplicateKeyError(duplicateKeyError(11001)))
      assert.isTrue(migration.isDuplicateKeyError({ code: '11000' }))
      assert.isTrue(migration.isDuplicateKeyError({ codeName: 'DuplicateKey' }))
      assert.isTrue(migration.isDuplicateKeyError({ cause: { code: 11000 } }))
      assert.isFalse(migration.isDuplicateKeyError({ code: 26 }))
      assert.isFalse(migration.isDuplicateKeyError(null))
    })
  })

  describe('#applyDedupe', () => {
    it('should delete the doomed records and then create the index', async () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', createdAt: 2000 },
        { _id: ID_3, claimTxid: TXID_A, cid: 'cid-c', createdAt: 3000 }
      ]
      const plan = migration.planDedupe(pins)
      const collection = makeFakeCollection({ indexes: [] })
      const log = sandbox.stub()

      const result = await migration.applyDedupe({
        collection,
        plan,
        auditLogPath: './audit.jsonl',
        appendFile: sandbox.stub().resolves(),
        log
      })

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

    it('should re-run the dedupe pass and retry the index once when createIndex hits E11000', async () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', createdAt: 2000 }
      ]
      let injected = false
      const collection = makeFakeCollection({
        pins,
        indexes: [],
        createIndexErrors: [duplicateKeyError(11000)],
        onCreateIndex: ({ collection: target }) => {
          if (injected) return
          injected = true
          // A live write lands after the first dedupe and before the build.
          target.pins = [
            ...target.pins,
            { _id: ID_3, claimTxid: TXID_B, cid: 'cid-c', createdAt: 1000 },
            { _id: ID_4, claimTxid: TXID_B, cid: 'cid-d', createdAt: 2000 }
          ]
        }
      })
      const log = sandbox.stub()

      const result = await migration.applyDedupe({
        collection,
        plan: migration.planDedupe(pins),
        auditLogPath: './audit.jsonl',
        appendFile: sandbox.stub().resolves(),
        log
      })

      assert.isTrue(result.rededuped)
      assert.isTrue(result.index.created)
      assert.equal(result.audit.written, 2)
      assert.deepEqual(
        collection.calls.filter(call => call.op === 'deleteOne').map(call => String(call.query._id)),
        [ID_2, ID_4]
      )
      assert.lengthOf(collection.calls.filter(call => call.op === 'createIndex'), 2)

      const output = log.getCalls().map(call => call.args[0]).join('\n')
      assert.match(output, /duplicate key/)
      assert.match(output, /Dedupe re-pass: 1 duplicate group\(s\), 1 record\(s\) to delete, 1 reconciliation record\(s\)/)
    })

    it('should stop with an operator message when the retried index build also hits a duplicate key', async () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', createdAt: 2000 }
      ]
      const collection = makeFakeCollection({
        pins,
        indexes: [],
        createIndexErrors: [duplicateKeyError(11000), duplicateKeyError(11001)]
      })
      const log = sandbox.stub()

      let thrown = null
      try {
        await migration.applyDedupe({
          collection,
          plan: migration.planDedupe(pins),
          auditLogPath: './audit.jsonl',
          appendFile: sandbox.stub().resolves(),
          log
        })
        assert.fail('should have thrown')
      } catch (err) {
        thrown = err
      }

      assert.instanceOf(thrown, Error)
      assert.isTrue(thrown.duplicateKey)
      assert.match(thrown.message, /^STOP:/)
      assert.include(thrown.message, 'live write is racing the migration')
      assert.include(thrown.message, 'No further records were deleted')
      assert.include(thrown.message, 'NOT created')
      assert.include(thrown.message, 'Deleted 1 duplicate record(s)')
      assert.equal(thrown.deleted, 1)
      assert.equal(thrown.auditWritten, 1)
      // No third attempt and no extra delete after the second failure.
      assert.lengthOf(collection.calls.filter(call => call.op === 'createIndex'), 2)
      assert.deepEqual(
        collection.calls.filter(call => call.op === 'deleteOne').map(call => String(call.query._id)),
        [ID_2]
      )

      const output = log.getCalls().map(call => call.args[0]).join('\n')
      assert.include(output, 'STOP: unique index')
    })

    it('should log every deletion with its _id and txid', async () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', createdAt: 2000 }
      ]
      const collection = makeFakeCollection({ indexes: [] })
      const log = sandbox.stub()

      await migration.applyDedupe({
        collection,
        plan: migration.planDedupe(pins),
        auditLogPath: './audit.jsonl',
        appendFile: sandbox.stub().resolves(),
        log
      })

      const deleteLog = log.getCalls().map(call => call.args[0]).find(line => line.startsWith('deleted _id='))
      assert.include(deleteLog, `_id=${ID_2}`)
      assert.include(deleteLog, `txid=${TXID_A}`)
      assert.include(deleteLog, 'cid=cid-b')
      assert.include(deleteLog, 'pinStatus=pending')
      assert.include(deleteLog, 'deletedCount=1')
    })

    it('should write the reconciliation artifact before the first delete', async () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: false, validClaim: null },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-a', recordTime: 2000, dataPinned: true, validClaim: true }
      ]
      const order = []
      const collection = makeFakeCollection({ indexes: [] })
      const originalDeleteOne = collection.deleteOne
      collection.deleteOne = async (query) => {
        order.push('delete')
        return originalDeleteOne(query)
      }
      const appendFile = sandbox.stub().callsFake(async () => { order.push('audit') })
      const log = sandbox.stub()

      const result = await migration.applyDedupe({
        collection,
        plan: migration.planDedupe(pins),
        auditLogPath: './audit.jsonl',
        appendFile,
        log
      })

      assert.isTrue(appendFile.calledOnce)
      assert.equal(appendFile.firstCall.args[0], './audit.jsonl')
      const lines = appendFile.firstCall.args[1].trim().split('\n')
      assert.lengthOf(lines, 1)
      assert.deepEqual(JSON.parse(lines[0]), {
        claimTxid: TXID_A,
        kept: {
          _id: ID_2,
          pinStatus: 'pinned',
          recordTime: 2000,
          cid: 'cid-a',
          validClaim: true,
          dataPinned: true
        },
        dropped: {
          _id: ID_1,
          pinStatus: 'pending',
          recordTime: 1000,
          cid: 'cid-a',
          validClaim: null,
          dataPinned: false
        },
        differingFields: ['pinStatus', 'validClaim', 'dataPinned', 'recordTime']
      })

      assert.equal(result.audit.written, 1)
      assert.deepEqual(result.deleted.map(doc => String(doc._id)), [ID_1])
      // The artifact must hit the disk before the row is destroyed.
      assert.equal(order[0], 'audit')
      assert.deepEqual(order.slice(1), ['delete'])
      assert.match(log.getCalls().map(call => call.args[0]).join('\n'), /wrote 1 reconciliation record/)
    })

    it('should abort before deleting when the audit log cannot be written', async () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', createdAt: 2000 }
      ]
      const collection = makeFakeCollection({ indexes: [] })

      try {
        await migration.applyDedupe({
          collection,
          plan: migration.planDedupe(pins),
          auditLogPath: '/read-only/audit.jsonl',
          appendFile: sandbox.stub().rejects(new Error('read-only filesystem')),
          log: sandbox.stub()
        })
        assert.fail('should have thrown')
      } catch (err) {
        assert.match(err.message, /read-only filesystem/)
      }

      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne'))
      assert.isUndefined(collection.calls.find(call => call.op === 'createIndex'))
    })

    it('should refuse to delete anything when a group has divergent pinned CIDs', async () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: true, validClaim: true },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', recordTime: 2000, dataPinned: true, validClaim: true }
      ]
      const collection = makeFakeCollection({ indexes: [] })
      const appendFile = sandbox.stub().resolves()

      try {
        await migration.applyDedupe({
          collection,
          plan: migration.planDedupe(pins),
          auditLogPath: './audit.jsonl',
          appendFile,
          log: sandbox.stub()
        })
        assert.fail('should have thrown')
      } catch (err) {
        assert.match(err.message, /DIFFERENT CIDs/)
      }

      assert.isTrue(appendFile.notCalled)
      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne'))
      assert.isUndefined(collection.calls.find(call => call.op === 'createIndex'))
    })

    it('should still create the index when there is nothing to dedupe', async () => {
      const pins = [{ _id: ID_1, claimTxid: TXID_A, cid: 'cid-a' }]
      const collection = makeFakeCollection({ indexes: [] })
      const appendFile = sandbox.stub().resolves()
      const result = await migration.applyDedupe({
        collection,
        plan: migration.planDedupe(pins),
        auditLogPath: './audit.jsonl',
        appendFile,
        log: sandbox.stub()
      })

      assert.lengthOf(result.deleted, 0)
      assert.equal(result.audit.written, 0)
      assert.isTrue(appendFile.notCalled)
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
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', createdAt: 2000 }
      ])
      const result = await migration.applyDedupe({
        collection,
        plan,
        auditLogPath: './audit.jsonl',
        appendFile: sandbox.stub().resolves(),
        log: sandbox.stub()
      })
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
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000, dataPinned: true },
        { _id: ID_2, claimTxid: TXID_A_UPPER, cid: 'cid-b', createdAt: 2000, dataPinned: false }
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
      assert.include(report, 'Claim txids with duplicates: 1')
      assert.include(report, 'Records to delete: 1')
      assert.include(report, 'Reconciliation records: 1')
      assert.include(report, TXID_A)
      assert.include(report, 'cid-a')
      assert.include(report, 'cid-b')
      assert.include(report, 'KEEP (strongest evidence):')
      assert.include(report, 'DELETE:')
      assert.include(report, 'distinct CIDs: 2')
    })

    it('should warn when a pinned record would be deleted', () => {
      const plan = migration.planDedupe([
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: true, validClaim: true },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-a', recordTime: 2000, dataPinned: true, validClaim: true }
      ])
      const report = migration.formatReport({ plan, target, mode: 'apply' })
      assert.include(report, 'WRITES ENABLED')
      assert.include(report, 'WARNING')
      assert.include(report, 'dataPinned')
    })

    it('should show the strongest-evidence keeper, not the earliest row', () => {
      const plan = migration.planDedupe([
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: false, validClaim: null },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-a', recordTime: 2000, dataPinned: true, validClaim: true }
      ])
      const report = migration.formatReport({ plan, target, mode: 'dry-run' })
      const keepLine = report.split('\n').find(line => line.startsWith('    _id='))
      assert.include(keepLine, `_id=${ID_2}`)
      assert.include(keepLine, 'pinStatus=pinned')
    })

    it('should count reconciliation records and name the audit log', () => {
      const plan = migration.planDedupe([
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: false, validClaim: null },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-a', recordTime: 2000, dataPinned: true, validClaim: true },
        { _id: ID_3, claimTxid: TXID_A, cid: 'cid-a', recordTime: 3000, dataPinned: false, validClaim: true }
      ])
      const report = migration.formatReport({
        plan,
        target,
        mode: 'dry-run',
        auditLogPath: '/var/log/claim-audit.jsonl'
      })

      assert.include(report, 'Reconciliation records: 2')
      assert.include(report, '/var/log/claim-audit.jsonl')
      assert.include(report, 'Integrity findings (divergent pinned CIDs): 0')
      assert.include(report, 'RECONCILE: differingFields=["pinStatus","validClaim","dataPinned","recordTime"]')
    })

    it('should print a prominent FINDING block and no keeper for divergent pinned CIDs', () => {
      const plan = migration.planDedupe([
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: true, validClaim: true },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', recordTime: 2000, dataPinned: true, validClaim: true }
      ])
      const report = migration.formatReport({ plan, target, mode: 'dry-run', auditLogPath: './audit.jsonl' })

      assert.include(report, 'FINDING')
      assert.include(report, 'TWO OR MORE PINNED ROWS WITH DIFFERENT CIDs')
      assert.include(report, 'Integrity findings (divergent pinned CIDs): 1')
      assert.include(report, 'Reconciliation records: 0')
      assert.include(report, 'no keeper chosen, nothing deleted')
      assert.notInclude(report, 'KEEP (strongest evidence):')
      assert.include(report, 'Records to delete: 0')
      assert.throws(() => migration.assertPlanIsSafeToApply(plan), /DIFFERENT CIDs/)
    })

    it('should print a prominent MALFORMED block and no keeper for a non-64-hex claim txid', () => {
      const plan = migration.planDedupe([
        { _id: ID_1, claimTxid: TXID_MALFORMED, cid: 'cid-a', recordTime: 1000, dataPinned: true, validClaim: true },
        { _id: ID_2, claimTxid: TXID_MALFORMED, cid: 'cid-b', recordTime: 2000, dataPinned: false, validClaim: null }
      ])
      const report = migration.formatReport({ plan, target, mode: 'dry-run', auditLogPath: './audit.jsonl' })

      assert.include(report, 'MALFORMED CLAIM TXID')
      assert.include(report, 'Malformed claim txids (not 64-hex): 1')
      assert.include(report, TXID_MALFORMED)
      assert.include(report, 'not 64-hex')
      assert.include(report, 'Records to delete: 0')
      assert.include(report, 'Reconciliation records: 0')
      assert.notInclude(report, 'KEEP (strongest evidence):')
      assert.throws(() => migration.assertPlanIsSafeToApply(plan), /not 64-character hex/)
    })

    it('should say so when there is nothing to dedupe', () => {
      const report = migration.formatReport({
        plan: migration.planDedupe([{ _id: ID_1, claimTxid: TXID_A, cid: 'cid-a' }]),
        target,
        mode: 'dry-run'
      })
      assert.include(report, 'No duplicate claim txids found')
    })
  })

  describe('#main', () => {
    const testConfig = { database: 'mongodb://localhost:27017/ipfs-file-pin-test', env: 'test' }

    function makeDeps ({
      pins,
      indexes = [],
      processEnv = {},
      createIndexErrors = [],
      onCreateIndex = null
    } = {}) {
      const collection = makeFakeCollection({ pins, indexes, createIndexErrors, onCreateIndex })
      const db = { collection: sandbox.stub().returns(collection) }
      const appendFile = sandbox.stub().resolves()
      return {
        collection,
        db,
        appendFile,
        deps: {
          processEnv,
          config: testConfig,
          connect: sandbox.stub().resolves(db),
          disconnect: sandbox.stub().resolves(),
          appendFile,
          log: sandbox.stub()
        }
      }
    }

    function makePins () {
      return [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', createdAt: 2000 },
        { _id: ID_3, claimTxid: TXID_B, cid: 'cid-c', createdAt: 1000 }
      ]
    }

    it('should only report in the default dry run mode', async () => {
      const { collection, appendFile, deps } = makeDeps({
        pins: makePins(),
        processEnv: { SVC_ENV: 'test' }
      })

      const result = await migration.main([], deps)

      assert.equal(result.mode, 'dry-run')
      assert.lengthOf(result.plan.groups, 1)
      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne'))
      assert.isUndefined(collection.calls.find(call => call.op === 'createIndex'))
      // The dry run must not touch the reconciliation artifact either.
      assert.isTrue(appendFile.notCalled)
      assert.equal(result.auditLogPath, migration.DEFAULT_AUDIT_LOG_PATH)
      assert.isTrue(deps.disconnect.calledOnce)
      const output = deps.log.getCalls().map(call => call.args[0]).join('\n')
      assert.include(output, 'Dry run: no writes were made')
      assert.include(output, 'Reconciliation records: 1')
      assert.include(output, TXID_A)
    })

    it('should dedupe, write the audit artifact and create the index with --apply', async () => {
      const { collection, db, appendFile, deps } = makeDeps({
        pins: makePins(),
        processEnv: { SVC_ENV: 'test' }
      })

      const result = await migration.main(['--apply', '--audit-log', './audit.jsonl'], deps)

      assert.equal(result.mode, 'apply')
      assert.lengthOf(result.applied.deleted, 1)
      assert.equal(String(result.applied.deleted[0]._id), ID_2)
      assert.isTrue(result.applied.index.created)
      assert.isTrue(result.applied.audit.written === 1)
      assert.equal(appendFile.firstCall.args[0], './audit.jsonl')
      assert.isTrue(deps.disconnect.calledOnce)
      assert.equal(db.collection.firstCall.args[0], 'pins')
      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne' && String(call.query._id) === ID_3))
    })

    it('should refuse to apply when two pinned rows share a claim txid with different CIDs', async () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: true, validClaim: true },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', recordTime: 2000, dataPinned: true, validClaim: true }
      ]
      const { collection, appendFile, deps } = makeDeps({ pins, processEnv: { SVC_ENV: 'test' } })

      try {
        await migration.main(['--apply'], deps)
        assert.fail('should have thrown')
      } catch (err) {
        assert.match(err.message, /DIFFERENT CIDs/)
      }

      // The finding block is printed before the refusal, not swallowed by it.
      const output = deps.log.getCalls().map(call => call.args[0]).join('\n')
      assert.include(output, 'TWO OR MORE PINNED ROWS WITH DIFFERENT CIDs')
      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne'))
      assert.isUndefined(collection.calls.find(call => call.op === 'createIndex'))
      assert.isTrue(appendFile.notCalled)
      assert.isTrue(deps.disconnect.calledOnce)
    })

    it('should flag a finding in the dry run without failing it', async () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', recordTime: 1000, dataPinned: true, validClaim: true },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', recordTime: 2000, dataPinned: true, validClaim: true }
      ]
      const { collection, appendFile, deps } = makeDeps({ pins, processEnv: { SVC_ENV: 'test' } })

      const result = await migration.main([], deps)
      const output = deps.log.getCalls().map(call => call.args[0]).join('\n')

      assert.equal(result.mode, 'dry-run')
      assert.lengthOf(result.plan.findings, 1)
      assert.include(output, 'FINDING')
      assert.include(output, '--apply will refuse to run')
      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne'))
      assert.isTrue(appendFile.notCalled)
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

    it('should report a second duplicate-key index failure as a STOP, not a silent half-done run', async () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_A, cid: 'cid-a', createdAt: 1000 },
        { _id: ID_2, claimTxid: TXID_A, cid: 'cid-b', createdAt: 2000 }
      ]
      const { collection, deps } = makeDeps({
        pins,
        processEnv: { SVC_ENV: 'test' },
        createIndexErrors: [duplicateKeyError(11000), duplicateKeyError(11000)]
      })

      let thrown = null
      try {
        await migration.main(['--apply'], deps)
        assert.fail('should have thrown')
      } catch (err) {
        thrown = err
      }

      assert.instanceOf(thrown, Error)
      assert.match(thrown.message, /^STOP:/)
      const output = deps.log.getCalls().map(call => call.args[0]).join('\n')
      assert.include(output, 'STOP: unique index')
      assert.include(output, 'live write is racing the migration')
      assert.lengthOf(collection.calls.filter(call => call.op === 'createIndex'), 2)
      assert.isTrue(deps.disconnect.calledOnce)
    })

    it('should print a malformed txid in the dry run and refuse --apply without deleting or indexing it', async () => {
      const pins = [
        { _id: ID_1, claimTxid: TXID_MALFORMED, cid: 'cid-a', recordTime: 1000, dataPinned: true, validClaim: true },
        { _id: ID_2, claimTxid: TXID_MALFORMED, cid: 'cid-b', recordTime: 2000, dataPinned: false, validClaim: null }
      ]
      const { collection, appendFile, deps } = makeDeps({ pins, processEnv: { SVC_ENV: 'test' } })

      const dry = await migration.main([], deps)
      assert.equal(dry.mode, 'dry-run')
      assert.lengthOf(dry.plan.malformed, 1)
      assert.lengthOf(dry.plan.deletes, 0)
      assert.include(deps.log.getCalls().map(call => call.args[0]).join('\n'), 'MALFORMED CLAIM TXID')
      assert.include(deps.log.getCalls().map(call => call.args[0]).join('\n'), TXID_MALFORMED)
      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne'))
      assert.isUndefined(collection.calls.find(call => call.op === 'createIndex'))
      assert.isTrue(appendFile.notCalled)

      let thrown = null
      try {
        await migration.main(['--apply'], deps)
        assert.fail('should have thrown')
      } catch (err) {
        thrown = err
      }

      assert.match(thrown.message, /not 64-character hex/)
      assert.include(deps.log.getCalls().map(call => call.args[0]).join('\n'), 'MALFORMED CLAIM TXID')
      assert.isUndefined(collection.calls.find(call => call.op === 'deleteOne'))
      assert.isUndefined(collection.calls.find(call => call.op === 'createIndex'))
      assert.isTrue(appendFile.notCalled)
    })

    it('should refuse to apply when a blank txid would break the unique index', async () => {
      const pins = [
        { _id: ID_1, claimTxid: '', cid: 'cid-a' },
        { _id: ID_2, claimTxid: ' ', cid: 'cid-b' },
        { _id: ID_3, claimTxid: TXID_A, cid: 'cid-c', createdAt: 1000 },
        { _id: ID_4, claimTxid: TXID_A, cid: 'cid-d', createdAt: 2000 }
      ]
      const { collection, deps } = makeDeps({ pins, processEnv: { SVC_ENV: 'test' } })

      try {
        await migration.main(['--apply'], deps)
        assert.fail('should have thrown')
      } catch (err) {
        assert.match(err.message, /blank claimTxid/)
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
