/*
  Unit tests for the ipfs Use Case library.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'
import cloneDeep from 'lodash.clonedeep'

// Local libraries
import IpfsUseCases from '../../../src/use-cases/ipfs.js'
import adapters from '../mocks/adapters/index.js'
import mockDataLib, { makeClaimTxDetails } from '../mocks/use-cases/ipfs-mock.js'
import config from '../../../config/index.js'
import PinDataModelMock from '../mocks/pin-model-mock.js'

describe('#ipfs-use-case', () => {
  let uut
  let sandbox
  let mockData
  // Original config values, restored after each test.
  let origPayoutAddress
  let origSatsPerMb
  let origMaxPinSize
  let origLighthouseApiKey

  before(async () => {
    // Delete all previous users in the database.
    // await testUtils.deleteAllUsers()
  })

  beforeEach(() => {
    sandbox = sinon.createSandbox()

    mockData = cloneDeep(mockDataLib)

    uut = new IpfsUseCases({ adapters })

    // PS010 v2.0.0: BCH payment config used by processPinClaim() and
    // validateSizeAndPayment(). The shared config object is restored after each
    // test.
    origPayoutAddress = config.payoutAddress
    origSatsPerMb = config.satsPerMb
    origMaxPinSize = config.maxPinSize
    uut.config.payoutAddress = mockDataLib.PAYOUT_ADDRESS
    uut.config.satsPerMb = 2000
    uut.config.acceptBchPayment = true

    // The Lighthouse mirror is opt-in. Disable it by default so no test can
    // reach the network; individual tests set a fake key when needed.
    origLighthouseApiKey = config.lighthouseApiKey
    config.lighthouseApiKey = ''
  })

  afterEach(() => {
    sandbox.restore()

    config.payoutAddress = origPayoutAddress
    config.satsPerMb = origSatsPerMb
    config.maxPinSize = origMaxPinSize
    config.lighthouseApiKey = origLighthouseApiKey
  })

  describe('#constructor', () => {
    it('should throw an error if adapters are not passed in', () => {
      try {
        uut = new IpfsUseCases()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of adapters must be passed in when instantiating IPFS Use Cases library.'
        )
      }
    })
    it('should handle unknow wallet interface', () => {
      sinon.stub(config, 'walletInterface').value('unknow')
      const uut = new IpfsUseCases({ adapters })
      assert.exists(uut.wallet)
    })
    it('should handle "web2" wallet interface', () => {
      sinon.stub(config, 'walletInterface').value('web2')
      const uut = new IpfsUseCases({ adapters })
      assert.exists(uut.wallet)
    })
  })

  describe('#processPinClaim', () => {
    const inObj = {
      proofOfBurnTxid: 'f5e4b4b7df7b1bdd8f0a5a1b3f6b7e8d9c0a1b2c3d4e5f60718293a4b5c6d7e8',
      cid: 'bafybeicd455l7c6mxiogptqcg6md474qmzzmzobgzu4vfms4wnek2hxguy',
      claimTxid: '09555a14fd2de71a54c0317a8a22ae17bc43512116b063e263e41b3fc94f8905',
      filename: 'test.txt',
      address: 'fake-address'
    }

    // Stub the two TX fetches: the BCH payment TX, then the claim TX. By
    // default the claim's OP_RETURN field 2 names the payment TX (P-2).
    function stubTxData (paymentTx = mockData.paymentValidTxDetails, claimTx = makeClaimTxDetails({ paymentTxid: paymentTx.txid })) {
      sandbox.stub(uut.wallet, 'getTxData')
        .onCall(0).resolves([paymentTx])
        .onCall(1).resolves([claimTx])
      sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()
    }

    it('should fail closed if PAYOUT_ADDRESS is not configured (F7)', async () => {
      uut.config.payoutAddress = undefined

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, false)
      assert.include(result.details, 'F7')
      assert.include(result.details, 'PAYOUT_ADDRESS')
    })

    it('should fail closed if SATS_PER_MB is not configured (F7)', async () => {
      uut.config.satsPerMb = null

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, false)
      assert.include(result.details, 'F7')
      assert.include(result.details, 'SATS_PER_MB')
    })

    it('should reject claims if BCH payments are disabled', async () => {
      uut.config.acceptBchPayment = false

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, false)
      assert.include(result.details, 'ACCEPT_BCH_PAYMENT')
    })

    it('should reject the claim if the payment TX cannot be fetched (F4)', async () => {
      sandbox.stub(uut.wallet, 'getTxData').rejects(new Error('test error'))
      sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, false)
      assert.include(result.details, 'F4')
    })

    it('should reject the claim if the payment TX is not returned (F4)', async () => {
      sandbox.stub(uut.wallet, 'getTxData').resolves([])
      sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, false)
      assert.include(result.details, 'F4')
    })

    it('should reject the claim if the payment went to another address (F2/F6)', async () => {
      const paymentTx = mockData.paymentWrongAddressTxDetails
      stubTxData(paymentTx)

      // The claim must name the presented payment TX (P-2), so that this test
      // exercises the F2/F6 address check rather than the binding check.
      const result = await uut.processPinClaim({ ...inObj, proofOfBurnTxid: paymentTx.txid })

      assert.equal(result.success, false)
      assert.include(result.details, 'F2/F6')
    })

    it('should reject a missing payment txid before sleeping (P-4)', async () => {
      const sleep = sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()
      const getTxData = sandbox.stub(uut.wallet, 'getTxData')

      const { proofOfBurnTxid, ...rest } = inObj

      try {
        await uut.processPinClaim(rest)

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'proofOfBurnTxid')
        assert.include(err.message, '64-character hex')
      }
      assert.equal(sleep.callCount, 0)
      assert.equal(getTxData.callCount, 0)
    })

    it('should reject a malformed payment txid before sleeping (P-4)', async () => {
      const sleep = sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()

      try {
        await uut.processPinClaim({ ...inObj, proofOfBurnTxid: 'abcd' })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'proofOfBurnTxid')
        assert.include(err.message, '64-character hex')
      }
      assert.equal(sleep.callCount, 0)
    })

    it('should reject a non-hex payment txid before sleeping (P-4)', async () => {
      const sleep = sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()

      try {
        await uut.processPinClaim({ ...inObj, proofOfBurnTxid: 'z'.repeat(64) })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'proofOfBurnTxid')
        assert.include(err.message, '64-character hex')
      }
      assert.equal(sleep.callCount, 0)
    })

    it('should reject a malformed claim txid before sleeping (P-4)', async () => {
      const sleep = sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()

      try {
        await uut.processPinClaim({ ...inObj, claimTxid: 'not-a-txid' })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'claimTxid')
        assert.include(err.message, '64-character hex')
      }
      assert.equal(sleep.callCount, 0)
    })

    it('should reject a claim that names itself as its own payment (P-2)', async () => {
      const sleep = sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()

      const result = await uut.processPinClaim({ ...inObj, claimTxid: inObj.proofOfBurnTxid })

      assert.equal(result.success, false)
      assert.include(result.details, 'P2')
      assert.equal(sleep.callCount, 0)
    })

    it('should soft-reject a claim whose field 2 names a different payment TX (P-2)', async () => {
      const otherPaymentTxid = 'aa'.repeat(32)
      const claimTx = makeClaimTxDetails({ paymentTxid: otherPaymentTxid })
      stubTxData(mockData.paymentValidTxDetails, claimTx)

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, false)
      assert.include(result.details, 'P2')
      assert.include(result.details, 'field 2')
      assert.include(result.details, otherPaymentTxid)
    })

    it('should soft-reject a claim with an unparseable OP_RETURN (P-2)', async () => {
      const claimTx = makeClaimTxDetails()
      claimTx.vout[0].scriptPubKey = {}
      stubTxData(mockData.paymentValidTxDetails, claimTx)

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, false)
      assert.include(result.details, 'P2')
      assert.include(result.details, 'parseable')
    })

    it('should soft-reject a claim without the PS010 §5.1 lokad (P-2)', async () => {
      const claimTx = makeClaimTxDetails({ scriptHex: '6a04534c500001010453454e44' })
      stubTxData(mockData.paymentValidTxDetails, claimTx)

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, false)
      assert.include(result.details, 'P2')
    })

    it('should catch, report, and throw errors', async () => {
      try {
        // The payment TX resolves, but the claim TX fetch throws.
        sandbox.stub(uut.wallet, 'getTxData')
          .onCall(0).resolves([mockData.paymentValidTxDetails])
          .onCall(1).rejects(new Error('test error'))
        sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()

        await uut.processPinClaim(inObj)

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'test error')
      }
    })

    it('should report if CID already has a valid claim awaiting download', async () => {
      stubTxData()
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({ cid: inObj.cid, validClaim: true, dataPinned: false })
      sandbox.stub(uut, 'pinCid').resolves()
      sandbox.stub(uut, 'handleRenewal').resolves(true)

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, true)
      assert.equal(result.details, 'CID already has valid pin claim and is awaiting download.')
    })

    it('should report if CID already has a valid claim and is pinned', async () => {
      stubTxData()
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({ cid: inObj.cid, validClaim: true, dataPinned: true })
      sandbox.stub(uut, 'pinCid').resolves()
      sandbox.stub(uut, 'handleRenewal').resolves(true)

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, true)
      assert.equal(result.details, 'CID already has valid pin claim. It has already been downloaded and pinned.')
    })

    it('should process a new pin claim and record the BCH payment', async () => {
      stubTxData()
      sandbox.stub(uut, 'pinCid').resolves()

      const origPins = uut.adapters.localdb.Pins
      let captured
      class PinsMock {
        constructor (model) { captured = model }
        async save () { return true }
        static async findOne () { return null }
      }
      uut.adapters.localdb.Pins = PinsMock

      try {
        const result = await uut.processPinClaim(inObj)

        assert.equal(result.success, true)
        assert.include(result.details, 'Pinned new file with CID')

        // The payment is recorded on the pin, keyed by the payment txid.
        assert.equal(captured.proofOfBurnTxid, inObj.proofOfBurnTxid)
        assert.equal(captured.paymentKind, 'bch-payment')
        assert.equal(captured.satsPaid, 3000)
        assert.equal(captured.payoutAddress, mockData.PAYOUT_ADDRESS)
        assert.notProperty(captured, 'tokensBurned')
      } finally {
        uut.adapters.localdb.Pins = origPins
      }
    })

    it('should adopt the new payment on a previously failed claim', async () => {
      stubTxData()
      sandbox.stub(uut, 'pinCid').resolves()
      sandbox.stub(uut, 'handleRenewal').resolves(true)

      const dbModel = { cid: inObj.cid, validClaim: null, dataPinned: false, save: sandbox.stub().resolves(true) }
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves(dbModel)

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, true)
      assert.equal(dbModel.satsPaid, 3000)
      assert.equal(dbModel.paymentKind, 'bch-payment')
      assert.equal(dbModel.payoutAddress, mockData.PAYOUT_ADDRESS)
      assert.isTrue(dbModel.save.calledOnce)
    })

    it('should archive the prior payment txid when adopting a new payment (P-6a)', async () => {
      stubTxData()
      sandbox.stub(uut, 'pinCid').resolves()
      sandbox.stub(uut, 'handleRenewal').resolves(true)

      const priorPaymentTxid = 'aa'.repeat(32)
      const olderPaymentTxid = 'bb'.repeat(32)
      const dbModel = {
        cid: inObj.cid,
        validClaim: null,
        dataPinned: false,
        proofOfBurnTxid: priorPaymentTxid,
        pobTxids: [olderPaymentTxid],
        save: sandbox.stub().resolves(true)
      }
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves(dbModel)

      const result = await uut.processPinClaim(inObj)

      assert.equal(result.success, true)
      assert.equal(dbModel.proofOfBurnTxid, inObj.proofOfBurnTxid)
      // The superseded txid is archived, newest first, and never duplicated.
      assert.deepEqual(dbModel.pobTxids, [olderPaymentTxid, priorPaymentTxid])
    })

    it('should create pobTxids when adopting a payment with no ledger (P-6a)', async () => {
      stubTxData()
      sandbox.stub(uut, 'pinCid').resolves()
      sandbox.stub(uut, 'handleRenewal').resolves(true)

      const priorPaymentTxid = 'cc'.repeat(32)
      const dbModel = {
        cid: inObj.cid,
        validClaim: false,
        dataPinned: false,
        proofOfBurnTxid: priorPaymentTxid,
        save: sandbox.stub().resolves(true)
      }
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves(dbModel)

      await uut.processPinClaim(inObj)

      assert.deepEqual(dbModel.pobTxids, [priorPaymentTxid])
    })

    describe('#payment txid reuse (F9)', () => {
      const CID_A = inObj.cid
      const CID_B = 'bafybeibnmm4t6vw7xw5v6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv'
      const CLAIM_A = 'ee'.repeat(32)
      const CLAIM_B = 'ff'.repeat(32)
      const CLAIM_A_RENEWAL = '11'.repeat(32)
      const payment = mockDataLib.paymentValidTxDetails
      const paymentTxid = payment.txid

      // Minimal in-memory stand-in for the Mongoose Pins model. It mirrors the
      // two lookups processPinClaim() performs: one by payment txid, one by CID.
      // `findOne` honours the en/strength-2 collation that the real query passes,
      // and records every call so tests can assert there is no `$regex` fallback.
      function makePinsMock (store) {
        class PinsMock {
          constructor (data) {
            Object.assign(this, data)
            if (!Array.isArray(this.claimTxids)) this.claimTxids = []
            if (!Array.isArray(this.pobTxids)) this.pobTxids = []
            this.save = sandbox.stub().resolves(this)
            store.push(this)
          }

          static async findOne (query, projection, options = {}) {
            PinsMock.calls.push({ query, options })
            const collation = options && options.collation
            return store.find(record => {
              if (typeof query.cid === 'string') return record.cid === query.cid
              if (typeof query.proofOfBurnTxid === 'string') {
                if (collation && collation.locale === 'en' && collation.strength === 2) {
                  return typeof record.proofOfBurnTxid === 'string' &&
                    record.proofOfBurnTxid.trim().toLowerCase() === query.proofOfBurnTxid.trim().toLowerCase()
                }
                return record.proofOfBurnTxid === query.proofOfBurnTxid
              }
              return false
            }) || null
          }
        }
        PinsMock.calls = []
        return PinsMock
      }

      // A store-level duplicate-key failure, shaped like the driver's
      // MongoServerError. The E11000 path must never leak this to the client.
      function duplicateKeyError () {
        return Object.assign(new Error('E11000 duplicate key error collection: test.pins index: proofOfBurnTxid_unique_ci'), {
          code: 11000,
          name: 'MongoServerError',
          keyPattern: { proofOfBurnTxid: 1 }
        })
      }

      // Pins mock for the E11000 path: the layer-1 pre-check misses (simulating
      // two concurrent racers), the insert throws, and the winner lookup then
      // returns `winner`.
      function makeRacePinsMock ({ winner, saveError = duplicateKeyError() }) {
        let paymentLookups = 0
        return class RacePinsMock {
          constructor (data) {
            Object.assign(this, data)
          }

          async save () {
            throw saveError
          }

          static async findOne (query, projection, options = {}) {
            if (typeof query.cid === 'string') return null
            if (typeof query.proofOfBurnTxid === 'string') {
              paymentLookups += 1
              // First call is the layer-1 pre-check; both racers miss it.
              if (paymentLookups === 1) return null
              return winner
            }
            return null
          }
        }
      }

      // Answer the wallet's TX fetches by txid: the payment TX first, then the
      // claim TX requested by each call to processPinClaim().
      function stubWallet (claimsByTxid) {
        sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()
        sandbox.stub(uut.wallet, 'getTxData').callsFake(async ([txid]) => {
          if (txid.toLowerCase() === paymentTxid.toLowerCase()) return [payment]
          const claim = claimsByTxid[txid]
          return claim ? [claim] : []
        })
        sandbox.stub(uut, 'pinCid').resolves()
      }

      function claim (cid, claimTxid) {
        return makeClaimTxDetails({ paymentTxid, claimTxid, cid })
      }

      it('should let the first CID claim a payment, reject a second CID reusing it, and still allow the first CID to renew', async () => {
        stubWallet({
          [CLAIM_A]: claim(CID_A, CLAIM_A),
          [CLAIM_B]: claim(CID_B, CLAIM_B),
          [CLAIM_A_RENEWAL]: claim(CID_A, CLAIM_A_RENEWAL)
        })

        const store = []
        const origPins = uut.adapters.localdb.Pins
        uut.adapters.localdb.Pins = makePinsMock(store)

        try {
          // 1. The first CID claims the payment.
          const first = await uut.processPinClaim({ ...inObj, cid: CID_A, claimTxid: CLAIM_A })
          assert.equal(first.success, true)
          assert.include(first.details, 'Pinned new file')
          assert.lengthOf(store, 1)
          assert.equal(store[0].cid, CID_A)
          assert.equal(store[0].proofOfBurnTxid, paymentTxid)

          // 2. A different CID reusing the same payment txid is rejected. It is
          // a soft rejection, not a thrown error, and never creates a record.
          const reused = await uut.processPinClaim({ ...inObj, cid: CID_B, claimTxid: CLAIM_B })
          assert.equal(reused.success, false)
          assert.include(reused.details, 'F9')
          assert.include(reused.details, paymentTxid)
          assert.include(reused.details, CID_A)
          assert.include(reused.details, 'One payment txid may back only one pin claim')
          assert.lengthOf(store, 1)
          assert.isUndefined(store.find(record => record.cid === CID_B))

          // 3. A re-claim / renewal of the SAME CID with the same payment txid
          // keeps working and updates the existing record.
          const renewal = await uut.processPinClaim({ ...inObj, cid: CID_A, claimTxid: CLAIM_A_RENEWAL })
          assert.equal(renewal.success, true)
          assert.lengthOf(store, 1)
          assert.equal(store[0].cid, CID_A)
          assert.equal(store[0].proofOfBurnTxid, paymentTxid)
          // The existing record is updated in place (the second save).
          assert.equal(store[0].save.callCount, 2)
        } finally {
          uut.adapters.localdb.Pins = origPins
        }
      })

      it('should reject a re-cased payment txid reused by a different CID', async () => {
        stubWallet({
          [CLAIM_A]: claim(CID_A, CLAIM_A),
          [CLAIM_B]: claim(CID_B, CLAIM_B)
        })

        const store = []
        const origPins = uut.adapters.localdb.Pins
        uut.adapters.localdb.Pins = makePinsMock(store)

        try {
          const first = await uut.processPinClaim({ ...inObj, cid: CID_A, claimTxid: CLAIM_A })
          assert.equal(first.success, true)

          // BCH txids are case-insensitive hex: upper-casing the known payment
          // txid must not dodge the F9 check.
          const reused = await uut.processPinClaim({
            ...inObj,
            cid: CID_B,
            claimTxid: CLAIM_B,
            proofOfBurnTxid: paymentTxid.toUpperCase()
          })

          assert.equal(reused.success, false)
          assert.include(reused.details, 'F9')
          assert.include(reused.details, CID_A)
          assert.lengthOf(store, 1)
        } finally {
          uut.adapters.localdb.Pins = origPins
        }
      })

      it('should normalize the payment txid on write and in the F9 lookup', async () => {
        stubWallet({ [CLAIM_A]: claim(CID_A, CLAIM_A) })

        const store = []
        const PinsMock = makePinsMock(store)
        const origPins = uut.adapters.localdb.Pins
        uut.adapters.localdb.Pins = PinsMock

        try {
          const result = await uut.processPinClaim({
            ...inObj,
            cid: CID_A,
            claimTxid: CLAIM_A,
            proofOfBurnTxid: `  ${paymentTxid.toUpperCase()}  `
          })

          assert.equal(result.success, true)
          assert.lengthOf(store, 1)
          // trim + lowercase, so the app and the collated index agree.
          assert.equal(store[0].proofOfBurnTxid, paymentTxid)

          const paymentLookup = PinsMock.calls.find(call => typeof call.query.proofOfBurnTxid !== 'undefined')
          assert.equal(paymentLookup.query.proofOfBurnTxid, paymentTxid)
        } finally {
          uut.adapters.localdb.Pins = origPins
        }
      })

      it('should find a legacy re-cased record through the collated exact lookup, with no $regex fallback', async () => {
        stubWallet({ [CLAIM_B]: claim(CID_B, CLAIM_B) })

        // A record written before normalization, in upper-case hex. Only the
        // collated equality query can match it; the old $regex fallback is gone.
        const store = [{ proofOfBurnTxid: paymentTxid.toUpperCase(), cid: CID_A }]
        const PinsMock = makePinsMock(store)
        const origPins = uut.adapters.localdb.Pins
        uut.adapters.localdb.Pins = PinsMock

        try {
          const result = await uut.processPinClaim({ ...inObj, cid: CID_B, claimTxid: CLAIM_B })

          assert.equal(result.success, false)
          assert.include(result.details, 'F9')
          assert.include(result.details, CID_A)
          assert.lengthOf(store, 1)

          const paymentLookups = PinsMock.calls.filter(call => typeof call.query.proofOfBurnTxid !== 'undefined')
          assert.isAtLeast(paymentLookups.length, 1)
          for (const lookup of paymentLookups) {
            assert.deepEqual(lookup.options.collation, { locale: 'en', strength: 2 })
            assert.isUndefined(lookup.query.proofOfBurnTxid.$regex)
            assert.isUndefined(lookup.query.proofOfBurnTxid.$options)
          }
        } finally {
          uut.adapters.localdb.Pins = origPins
        }
      })

      it('should convert an E11000 race on insert into the F9 soft rejection (different CID)', async () => {
        stubWallet({ [CLAIM_B]: claim(CID_B, CLAIM_B) })

        const PinsMock = makeRacePinsMock({ winner: { cid: CID_A, proofOfBurnTxid: paymentTxid } })
        const origPins = uut.adapters.localdb.Pins
        uut.adapters.localdb.Pins = PinsMock

        try {
          const result = await uut.processPinClaim({ ...inObj, cid: CID_B, claimTxid: CLAIM_B })

          assert.equal(result.success, false)
          assert.include(result.details, 'F9')
          assert.include(result.details, paymentTxid)
          assert.include(result.details, CID_A)
          assert.notInclude(result.details, 'E11000')
        } finally {
          uut.adapters.localdb.Pins = origPins
        }
      })

      it('should treat an E11000 race as idempotent success when the winner has the same CID', async () => {
        stubWallet({ [CLAIM_A]: claim(CID_A, CLAIM_A) })

        const PinsMock = makeRacePinsMock({ winner: { cid: CID_A, proofOfBurnTxid: paymentTxid } })
        const origPins = uut.adapters.localdb.Pins
        uut.adapters.localdb.Pins = PinsMock

        try {
          const result = await uut.processPinClaim({ ...inObj, cid: CID_A, claimTxid: CLAIM_A })

          assert.equal(result.success, true)
          assert.include(result.details, 'same CID')
          assert.include(result.details, CID_A)
        } finally {
          uut.adapters.localdb.Pins = origPins
        }
      })

      it('should not convert a non-duplicate save error into F9', async () => {
        stubWallet({ [CLAIM_A]: claim(CID_A, CLAIM_A) })

        const PinsMock = makeRacePinsMock({ winner: null, saveError: new Error('disk full') })
        const origPins = uut.adapters.localdb.Pins
        uut.adapters.localdb.Pins = PinsMock

        try {
          await uut.processPinClaim({ ...inObj, cid: CID_A, claimTxid: CLAIM_A })
          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.message, 'disk full')
        } finally {
          uut.adapters.localdb.Pins = origPins
        }
      })
    })
  })

  describe('#handleRenewal', () => {
    it('should throw error if the cid is not a string', async () => {
      try {
        const pinData = {
          cid: 123,
          address: 'fake-address',
          claimTxid: '09555a14fd2de71a54c0317a8a22ae17bc43512116b063e263e41b3fc94f8905',
          proofOfBurnTxid: '5bfcdca588830245dcd9353f45bb1d06640d7fada0000160ae2789a887b23766'
        }
        await uut.handleRenewal(pinData, mockData.claimValidTxDetails01, mockData.pobValidTxDetails01)
      } catch (err) {
        assert.include(err.message, 'cid must be a string')
      }
    })
    it('should throw error if the address is not a string', async () => {
      try {
        const pinData = {
          cid: 'bafybeicd455l7c6mxiogptqcg6md474qmzzmzobgzu4vfms4wnek2hxguy',
          address: 123,
          claimTxid: '09555a14fd2de71a54c0317a8a22ae17bc43512116b063e263e41b3fc94f8905',
          proofOfBurnTxid: '5bfcdca588830245dcd9353f45bb1d06640d7fada0000160ae2789a887b23766'
        }
        await uut.handleRenewal(pinData, mockData.claimValidTxDetails01, mockData.pobValidTxDetails01)
      } catch (err) {
        assert.include(err.message, 'address must be a string')
      }
    })
    it('should return false if the claim txid is the same as the existing claim txid', async () => {
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({ claimTxid: '09555a14fd2de71a54c0317a8a22ae17bc43512116b063e263e41b3fc94f8905', save: async () => { } })

      const pinData = {
        cid: 'bafybeicd455l7c6mxiogptqcg6md474qmzzmzobgzu4vfms4wnek2hxguy',
        address: 'fake-address',
        claimTxid: '09555a14fd2de71a54c0317a8a22ae17bc43512116b063e263e41b3fc94f8905',
        proofOfBurnTxid: '5bfcdca588830245dcd9353f45bb1d06640d7fada0000160ae2789a887b23766'
      }
      const result = await uut.handleRenewal(pinData, mockData.claimValidTxDetails01, mockData.pobValidTxDetails01)
      assert.equal(result, false)
    })
    it('should return false if the proof of burn txid is the same as the existing proof of burn txid', async () => {
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({ proofOfBurnTxid: '5bfcdca588830245dcd9353f45bb1d06640d7fada0000160ae2789a887b23766', save: async () => { } })

      const pinData = {
        cid: 'bafybeicd455l7c6mxiogptqcg6md474qmzzmzobgzu4vfms4wnek2hxguy',
        address: 'fake-address',
        claimTxid: '09555a14fd2de71a54c0317a8a22ae17bc43512116b063e263e41b3fc94f8905',
        proofOfBurnTxid: '5bfcdca588830245dcd9353f45bb1d06640d7fada0000160ae2789a887b23766'
      }
      const result = await uut.handleRenewal(pinData, mockData.claimValidTxDetails01, mockData.pobValidTxDetails01)
      assert.equal(result, false)
    })
    it('should return false if the claim txid is already handled', async () => {
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({ claimTxids: ['09555a14fd2de71a54c0317a8a22ae17bc43512116b063e263e41b3fc94f8905'], pobTxids: [], save: async () => { } })

      const pinData = {
        cid: 'bafybeicd455l7c6mxiogptqcg6md474qmzzmzobgzu4vfms4wnek2hxguy',
        address: 'fake-address',
        claimTxid: '09555a14fd2de71a54c0317a8a22ae17bc43512116b063e263e41b3fc94f8905',
        proofOfBurnTxid: '5bfcdca588830245dcd9353f45bb1d06640d7fada0000160ae2789a887b23766'
      }
      const result = await uut.handleRenewal(pinData, mockData.claimValidTxDetails01, mockData.pobValidTxDetails01)
      assert.equal(result, false)
    })
    it('should return false if the proof of burn txid is already handled', async () => {
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({ claimTxids: [], pobTxids: ['5bfcdca588830245dcd9353f45bb1d06640d7fada0000160ae2789a887b23766'], save: async () => { } })

      const pinData = {
        cid: 'bafybeicd455l7c6mxiogptqcg6md474qmzzmzobgzu4vfms4wnek2hxguy',
        address: 'fake-address',
        claimTxid: '09555a14fd2de71a54c0317a8a22ae17bc43512116b063e263e41b3fc94f8905',
        proofOfBurnTxid: '5bfcdca588830245dcd9353f45bb1d06640d7fada0000160ae2789a887b23766'
      }
      const result = await uut.handleRenewal(pinData, mockData.claimValidTxDetails01, mockData.pobValidTxDetails01)
      assert.equal(result, false)
    })

    it('should save renewal data', async () => {
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({ claimTxids: [], pobTxids: [], save: async () => { } })

      const pinData = {
        cid: 'bafybeicd455l7c6mxiogptqcg6md474qmzzmzobgzu4vfms4wnek2hxguy',
        address: 'fake-address',
        claimTxid: '09555a14fd2de71a54c0317a8a22ae17bc43512116b063e263e41b3fc94f8905',
        proofOfBurnTxid: '5bfcdca588830245dcd9353f45bb1d06640d7fada0000160ae2789a887b23766'
      }
      const result = await uut.handleRenewal(pinData, mockData.claimValidTxDetails01, mockData.pobValidTxDetails01)
      assert.equal(result, true)
    })
  })
  describe('#_getCid', () => {
    it('should get a file from the IPFS network', async () => {
      sandbox.stub(uut.adapters.ipfs.ipfs.blockstore, 'get').resolves(true)
      sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'stat').resolves({ fileSize: 1000 })

      const result = await uut._getCid({ cid: 'fake-cid' })

      assert.equal(result, 1000)
    })
    it('should calculate file size', async () => {
      sandbox.stub(uut.adapters.ipfs.ipfs.blockstore, 'get').resolves(true)
      sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'stat').resolves({ fileSize: undefined })
      // Mock an async iterable that yields file chunks
      sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'ls').callsFake(async function * () {
        yield { size: 500 } // mock folder file
        yield { size: 500 } // mock folder file
      })

      const result = await uut._getCid({ cid: 'fake-cid' })

      assert.equal(result, 1000)
    })

    it('should throw an error if there is a file download issue', async () => {
      try {
        sandbox.stub(uut.adapters.ipfs.ipfs.blockstore, 'get').rejects(new Error('test error'))

        await uut._getCid({ cid: 'fake-cid' })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'test error')
      }
    })
  })

  describe('#pinCid', () => {
    it('should return false and remove pin model if file is too big', async () => {
      // Mock dependencies and force desired code path.
      sandbox.stub(uut, '_getCid').resolves([1, 2, 3, 4, 5])
      sandbox.stub(uut.CID, 'parse').returns('fake-cid')
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(false)
      const spy = sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({ cid: 'fake-cid', remove: () => { } })
      uut.config.maxPinSize = 2

      const pin = {
        cid: 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta',
        save: async () => { }
      }

      const result = await uut.pinCid(pin)

      assert.equal(result, false)
      assert.equal(spy.callCount, 1)
    })
    it('should skip model removal error if it fails', async () => {
      // Mock dependencies and force desired code path.
      sandbox.stub(uut, '_getCid').resolves([1, 2, 3, 4, 5])
      sandbox.stub(uut.CID, 'parse').returns('fake-cid')
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(false)
      const spy = sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({ cid: 'fake-cid', remove: () => { throw new Error('test error') } })
      uut.config.maxPinSize = 2

      const pin = {
        cid: 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta',
        save: async () => { }
      }

      const result = await uut.pinCid(pin)

      assert.equal(result, false)
      assert.equal(spy.callCount, 1)
    })

    it('should return true if file is successfully pinned', async () => {
      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

      // Mock dependencies
      sandbox.stub(uut, '_getCid').resolves(1000)
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(true)
      uut.config.maxPinSize = 100

      const inObj = {
        cid,
        save: async () => { }
      }

      const result = await uut.pinCid(inObj)

      assert.equal(result, true)
    })

    it('should keep the local pin when the Lighthouse mirror fails', async () => {
      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

      config.lighthouseApiKey = 'fake-lighthouse-key'

      uut.config.maxPinSize = 100
      sandbox.stub(uut, '_getCidWithTimeout').resolves(1000)
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(true)
      // The upload fails immediately: no PIN-CID attempt, no gateway verify.
      const fetchStub = sandbox.stub(uut, 'fetch').rejects(new Error('network down'))
      sandbox.stub(uut, '_sleep').resolves()

      let saveCount = 0
      const pin = {
        cid,
        satsPaid: 3000,
        filename: 'test.png',
        claimTxDetails: {},
        save: async () => { saveCount++ }
      }

      const result = await uut.pinCid(pin)

      assert.equal(result, true)
      assert.isTrue(pin.dataPinned)
      assert.equal(pin.lighthouseStatus, 'error')
      // Once for the pin record, once for the mirror status.
      assert.equal(saveCount, 2)
      assert.equal(fetchStub.callCount, 1)
    })

    it('should return false and record failure when download queue throws', async () => {
      // Mock dependencies and force desired code path
      sandbox.stub(uut.retryQueue, 'addToQueue').throws(new Error('test error'))

      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'
      const pin = {
        cid,
        downloadTries: 0,
        save: async () => { }
      }

      const result = await uut.pinCid(pin)

      assert.equal(result, false)
      assert.equal(pin.downloadTries, 1)
      assert.isNumber(pin.nextRetryAt)
      assert.isFalse(uut.pinIsBeingTracked(cid))
    })

    it('should return true if file is already being tracked and pinned', async () => {
      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

      // Mock dependencies
      sandbox.stub(uut, 'pinIsBeingTracked').returns(true)

      const inObj = {
        cid,
        save: async () => { }
      }

      const result = await uut.pinCid(inObj)

      assert.equal(result, true)
    })

    it('should record the pin when routing.provide() aborts', async () => {
      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

      uut.config.maxPinSize = 100
      sandbox.stub(uut, '_getCidWithTimeout').resolves(1000)
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(true)
      sandbox.stub(uut.adapters.ipfs.ipfs.pins, 'add').callsFake(async function * () {
        yield cid
      })
      sandbox.stub(uut.adapters.ipfs.ipfs.routing, 'provide').rejects(
        Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR', type: 'aborted' })
      )

      let saveCount = 0
      const pin = {
        cid,
        satsPaid: 3000,
        filename: 'test.png',
        claimTxDetails: {},
        save: async () => { saveCount++ }
      }

      const result = await uut.pinCid(pin)

      assert.equal(result, true)
      assert.equal(saveCount, 1)
      assert.isTrue(pin.dataPinned)
      assert.isTrue(pin.validClaim)
      assert.equal(pin.fileSize, 1000)
    })

    it('should return true if file is already pinned', async () => {
      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

      // Mock dependencies
      uut.config.maxPinSize = 100
      sandbox.stub(uut, '_getCidWithTimeout').resolves(1000)
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(true)
      sandbox.stub(uut.adapters.ipfs.ipfs.pins, 'add').throws(new Error('Already pinned'))

      const inObj = {
        cid,
        save: async () => { }
      }

      const result = await uut.pinCid(inObj)

      assert.equal(result, true)
    })
    it('should catch error if cid cannot be added to IPFS', async () => {
      try {
        const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

        // Mock dependencies
        uut.config.maxPinSize = 100
        sandbox.stub(uut, '_getCidWithTimeout').resolves(1000)
        sandbox.stub(uut, 'validateSizeAndPayment').resolves(true)
        sandbox.stub(uut.adapters.ipfs.ipfs.pins, 'add').throws(new Error('IPFS add error'))

        const inObj = {
          cid,
          save: async () => { }
        }

        const result = await uut.pinCid(inObj)

        assert.equal(result, false)
      } catch (error) {
        assert.include(error.message, 'IPFS add error')
      }
    })
    it('should return false if fileSize cannot be retrieved', async () => {
      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

      // Mock dependencies
      uut.config.maxPinSize = 100
      sandbox.stub(uut, '_getCidWithTimeout').resolves(undefined)
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(true)

      const inObj = {
        cid,
        save: async () => { }
      }

      const result = await uut.pinCid(inObj)

      assert.equal(result, false)
    })

    it('should throw error if adding pin throws an unexpected error', async () => {
      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

      // Mock dependencies
      uut.config.maxPinSize = 100
      sandbox.stub(uut.retryQueue, 'addToQueue').rejects('test error')
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(true)

      const inObj = {
        cid,
        save: async () => { }
      }

      try {
        await uut.pinCid(inObj)

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, '')
      }
    })
  })

  describe('#getPinStatus', () => {
    it('should throw error if CID is not provided', async () => {
      try {
        await uut.getPinStatus({})

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'CID is undefined')
      }
    })

    it('should return the database model', async () => {
      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

      // Mock dependencies and force desired code path
      sandbox.stub(uut.adapters.localdb.Pins, 'find').resolves([{ cid }])

      const result = await uut.getPinStatus({ cid })
      // console.log('result: ', result)

      assert.equal(result.cid, cid)
    })
  })

  describe('#downloadFile', () => {
    it('should throw error if CID is not provided', async () => {
      try {
        await uut.downloadFile({})

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'CID is undefined')
      }
    })

    it('should throw error if database model does not exist', async () => {
      try {
        const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

        // Mock dependencies and force desired code path
        sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves(undefined)
        sandbox.stub(uut.adapters.localdb.LocalPins, 'findOne').resolves(undefined)

        await uut.downloadFile({ cid })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'Database model for CID')
      }
    })

    it('should throw error if file has not been pinned', async () => {
      try {
        const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

        // Mock dependencies and force desired code path
        sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({
          dataPinned: false
        })

        await uut.downloadFile({ cid })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'File has not been pinned. Not available.')
      }
    })

    it('should return a read stream if the file is pinned', async () => {
      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

      // Mock dependencies and force desired code path
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({
        dataPinned: true,
        filename: 'test.txt'
      })
      // sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'ls').resolves({})

      const result = await uut.downloadFile({ cid })
      // console.log('result: ', result)

      assert.property(result, 'filename')
      assert.property(result, 'readStream')

      assert.equal(result.filename, 'test.txt')
    })
    it('should handle directory download', async () => {
      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

      // Mock dependencies and force desired code path
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({
        dataPinned: true,
        filename: 'test.txt'
      })

      sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'ls').callsFake(async function * () {
        yield { path: 'dir/file' } // mock folder file
        yield { path: 'dir/file' } // mock folder file
      })

      const result = await uut.downloadFile({ cid, listDir: true })
      // console.log('result: ', result)

      assert.property(result, 'filename')
      assert.property(result, 'readStream')

      assert.include(result.filename, 'html')
    })
    it('should download by name', async () => {
      const cid = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'

      // Mock dependencies and force desired code path
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({
        dataPinned: true,
        filename: 'test.txt'
      })

      sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'ls').callsFake(async function * () {
        yield { path: 'dir/file' } // mock folder file
        yield { path: 'dir/file' } // mock folder file
      })

      const result = await uut.downloadFile({ cid, name: 'test.txt', listDir: true })
      // console.log('result: ', result)

      assert.property(result, 'filename')
      assert.property(result, 'readStream')

      assert.equal(result.filename, 'test.txt')
    })
  })
  describe('#getUnprocessedPins', () => {
    it('should get unprocessed pins', async () => {
      sandbox.stub(uut.adapters.localdb.Pins, 'find').resolves([{ validClaim: null }])

      const result = await uut.getUnprocessedPins()
      assert.isArray(result)
    })
    it('should handle error', async () => {
      try {
        sandbox.stub(uut.adapters.localdb.Pins, 'find').throws(new Error('test error'))

        await uut.getUnprocessedPins()
        assert.fail('Unexpected code path')
      } catch (error) {
        assert.include(error.message, 'test error')
      }
    })
  })

  describe('#getPinClaims', () => {
    it('should return paginated pin claims', async () => {
      // Create mock data
      const pins = []
      for (let i = 0; i < 40; i++) {
        pins.push({
          recordTime: i,
          proofOfBurnTxid: 'fake-txid',
          cid: 'fake-cid',
          claimTxid: 'fake-txid',
          address: 'fake-address',
          filename: 'fake-filename',
          validClaim: true,
          dataPinned: true,
          paymentKind: 'bch-payment',
          satsPaid: 3000,
          payoutAddress: 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr'
        })
      }

      // Create a Pins model mock that includes both find() and countDocuments()
      const Pins = {
        find: () => {
          return {
            sort: () => ({
              skip: () => ({
                limit: () => pins.slice(0, 20)
              })
            })
          }
        },
        countDocuments: async () => pins.length
      }

      // Replace the Pins model in the adapters
      uut.adapters.localdb.Pins = Pins

      const result = await uut.getPinClaims({ page: 1 })

      // Test the pagination metadata
      assert.property(result, 'success')
      assert.property(result, 'pins')
      assert.property(result, 'pagination')

      // Test pagination object properties
      assert.equal(result.pagination.currentPage, 1)
      assert.equal(result.pagination.totalPages, 2)
      assert.equal(result.pagination.pageSize, 20)
      assert.equal(result.pagination.totalItems, 40)

      // Test the pins array
      assert.equal(result.success, true)
      assert.equal(result.pins.length, 20)

      // Test that the newest entry is first
      // assert.equal(result.pins[0].recordTime, 39)
    })
    it('should handle error', async () => {
      try {
        sandbox.stub(uut.adapters.localdb.Pins, 'countDocuments').throws(new Error('test error'))
        await uut.getPinClaims({ page: 1 })
      } catch (error) {
        assert.include(error.message, 'test error')
      }
    })
  })
  describe('#pinCidForTimerController', () => {
    it('should try to get cid', async () => {
      sandbox.stub(uut, '_tryToGetCid').resolves()
      const result = await uut.pinCidForTimerController({ cid: 'fake-cid' })
      assert.equal(result, true)
    })
    it('should skip if cid is already being tracked', async () => {
      sandbox.stub(uut, 'pinIsBeingTracked').returns(true)
      const spy = sandbox.stub(uut, '_tryToGetCid').resolves()

      const result = await uut.pinCidForTimerController({ cid: 'fake-cid' })

      assert.equal(result, true)
      assert.equal(spy.callCount, 0)
    })
    it('should catch error', async () => {
      try {
        sandbox.stub(uut, '_tryToGetCid').throws(new Error('test error'))
        await uut.pinCidForTimerController({ cid: 'fake-cid' })

        assert.fail('Unexpected code path')
      } catch (error) {
        assert.include(error.message, 'test error')
      }
    })
  })
  describe('#_tryToGetCid', () => {
    it('should return true if data is pinned', async () => {
      // Mock data
      const mockPinModel = Object.assign({}, PinDataModelMock.pinModelMock)
      mockPinModel.dataPinned = true

      const result = await uut._tryToGetCid({ pinData: mockPinModel })
      assert.equal(result, true)
    })
    it('should store downloadTries and nextRetryAt if fileSize cannot be retrieved', async () => {
      //  Stub functions
      sandbox.stub(uut, '_getCidWithTimeout').resolves(undefined)

      // Mock data
      const mockPinModel = Object.assign({}, PinDataModelMock.pinModelMock)
      mockPinModel.dataPinned = false
      mockPinModel.downloadTries = 0
      mockPinModel.save = async () => { }

      // Call function
      const result = await uut._tryToGetCid({ pinData: mockPinModel })
      assert.equal(result, false)
      assert.equal(mockPinModel.downloadTries, 1)
      assert.isNumber(mockPinModel.nextRetryAt)
      assert.isNumber(mockPinModel.lastDownloadAttempt)
      assert.isFalse(uut.pinIsBeingTracked(mockPinModel.cid))
    })
    it('should store downloadTries when download times out or throws', async () => {
      sandbox.stub(uut, '_getCidWithTimeout').rejects(new Error('Operation timed out after 300000 ms'))

      const mockPinModel = Object.assign({}, PinDataModelMock.pinModelMock)
      mockPinModel.dataPinned = false
      mockPinModel.downloadTries = 0
      mockPinModel.save = async () => { }

      const result = await uut._tryToGetCid({ pinData: mockPinModel })

      assert.equal(result, false)
      assert.equal(mockPinModel.downloadTries, 1)
      assert.isNumber(mockPinModel.nextRetryAt)
      assert.isFalse(uut.pinIsBeingTracked(mockPinModel.cid))
    })
    it('should skip if cid is already being tracked', async () => {
      sandbox.stub(uut, 'pinIsBeingTracked').returns(true)
      const spy = sandbox.stub(uut, '_getCidWithTimeout')

      const mockPinModel = Object.assign({}, PinDataModelMock.pinModelMock)
      mockPinModel.dataPinned = false

      const result = await uut._tryToGetCid({ pinData: mockPinModel })

      assert.equal(result, true)
      assert.equal(spy.callCount, 0)
    })
    it('should return true if data is pinned', async () => {
      // Mock data
      const mockPinModel = Object.assign({}, PinDataModelMock.pinModelMock)
      mockPinModel.dataPinned = true

      // Call function
      const result = await uut._tryToGetCid({ pinData: mockPinModel })
      assert.equal(result, true)
    })
    it('should pin a valid claim', async () => {
      // Stub functions
      sandbox.stub(uut, '_getCidWithTimeout').resolves(1000)
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(true)
      sandbox.stub(uut.adapters.ipfs.ipfs.pins, 'add').callsFake(async function * () {})

      // Mock data
      const mockPinModel = Object.assign({}, PinDataModelMock.pinModelMock)
      mockPinModel.dataPinned = false

      // Call function
      mockPinModel.save = async () => { }
      const result = await uut._tryToGetCid({ pinData: mockPinModel })
      assert.equal(result, true)
      assert.equal(mockPinModel.dataPinned, true)
      assert.isFalse(uut.pinIsBeingTracked(mockPinModel.cid))
    })

    it('should mirror the pin to Lighthouse from the timer path', async () => {
      sandbox.stub(uut, '_getCidWithTimeout').resolves(1000)
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(true)
      sandbox.stub(uut.adapters.ipfs.ipfs.pins, 'add').callsFake(async function * () {})
      // Mirroring itself is covered by the lighthouse-mirror tests.
      const mirrorSpy = sandbox.stub(uut, '_mirrorToLighthouse').resolves()

      const mockPinModel = Object.assign({}, PinDataModelMock.pinModelMock)
      mockPinModel.dataPinned = false
      mockPinModel.save = async () => { }

      const result = await uut._tryToGetCid({ pinData: mockPinModel })

      assert.equal(result, true)
      assert.equal(mirrorSpy.callCount, 1)
      assert.equal(mirrorSpy.firstCall.args[0], mockPinModel.cid)
    })
    it('should handle ipfs add "already pinned" error', async () => {
      // Stub functions
      sandbox.stub(uut, '_getCidWithTimeout').resolves(1000)
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(true)
      sandbox.stub(uut.adapters.ipfs.ipfs.pins, 'add').throws(new Error('Already pinned'))

      // Mock data
      const mockPinModel = Object.assign({}, PinDataModelMock.pinModelMock)
      mockPinModel.dataPinned = false
      mockPinModel.save = async () => { }

      // Call function
      const result = await uut._tryToGetCid({ pinData: mockPinModel })
      assert.equal(result, true)
      assert.equal(mockPinModel.dataPinned, true)
    })
    it('should record failure and return false on ipfs add error', async () => {
      // Stub functions
      sandbox.stub(uut, '_getCidWithTimeout').resolves(1000)
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(true)
      sandbox.stub(uut.adapters.ipfs.ipfs.pins, 'add').throws(new Error('unknown error'))

      // Mock data
      const mockPinModel = Object.assign({}, PinDataModelMock.pinModelMock)
      mockPinModel.dataPinned = false
      mockPinModel.downloadTries = 0
      mockPinModel.save = async () => { }

      // Call function
      const result = await uut._tryToGetCid({ pinData: mockPinModel })

      assert.equal(result, false)
      assert.equal(mockPinModel.downloadTries, 1)
      assert.isFalse(uut.pinIsBeingTracked(mockPinModel.cid))
    })
    it('should remove pindata if is not a valid claim', async () => {
      // Mock function
      uut.adapters.localdb.Pins = {
        findOne: () => {
          return {
            dataPinned: false
          }
        }
      }

      // Mock data
      const mockPinModel = Object.assign({}, PinDataModelMock.pinModelMock)
      mockPinModel.dataPinned = false
      mockPinModel.remove = async () => { }

      // Stub functions
      sandbox.stub(uut, '_getCidWithTimeout').resolves(1000)
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(false)
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves(mockPinModel)

      // Call function
      const result = await uut._tryToGetCid({ pinData: mockPinModel })
      assert.equal(result, false)
    })
    it('should skip error on remove database model', async () => {
      // Mock function
      uut.adapters.localdb.Pins = {
        findOne: () => {
          return {
            dataPinned: false
          }
        }
      }

      // Mock data
      const mockPinModel = Object.assign({}, PinDataModelMock.pinModelMock)
      mockPinModel.dataPinned = false
      mockPinModel.remove = async () => { throw new Error('test error') }

      // Stub functions
      sandbox.stub(uut, '_getCidWithTimeout').resolves(1000)
      sandbox.stub(uut, 'validateSizeAndPayment').resolves(false)
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves(mockPinModel)

      // Call function
      const result = await uut._tryToGetCid({ pinData: mockPinModel })
      assert.equal(result, false)
    })
  })
  describe('#_recordDownloadFailure', () => {
    it('should increment downloadTries and set backoff fields', async () => {
      const pinData = {
        cid: 'fake-cid',
        downloadTries: 1,
        save: async () => { }
      }
      uut.trackPin(pinData.cid)

      const result = await uut._recordDownloadFailure(pinData)

      assert.equal(result.downloadTries, 2)
      assert.isNumber(result.lastDownloadAttempt)
      assert.isTrue(result.nextRetryAt > Date.now())
      assert.isFalse(uut.pinIsBeingTracked(pinData.cid))
    })

    it('should persist the 35th failure without throwing', async () => {
      let saveCount = 0
      const pinData = {
        cid: 'bafybeicorjdgar5wzmig35jdmypr6oowestaunu5gsnwdricf42j526r4u',
        downloadTries: 34,
        save: async () => { saveCount++ }
      }

      const before = Date.now()
      const result = await uut._recordDownloadFailure(pinData)
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000

      assert.equal(saveCount, 1)
      assert.equal(result.downloadTries, 35)
      assert.isTrue(Number.isFinite(new Date(result.nextRetryAt).getTime()))
      assert.isAbove(result.nextRetryAt, before)
      // The backoff is capped at 30 days. Allow a second of slack: the
      // Date.now() inside _recordDownloadFailure() can tick past the `before`
      // sample above, which otherwise fails this assertion intermittently.
      assert.isAtMost(result.nextRetryAt - before, thirtyDaysMs + 1000)
    })
  })
  describe('#validateSizeAndPayment', () => {
    it('should return false if file size is greater than max pin size', async () => {
      // Mock data
      uut.config.maxPinSize = 100000
      const inObj = { fileSize: 123456, satsPaid: 1000000 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, false)
    })

    it('should return true when the BCH payment covers the dust-bounded floor', async () => {
      // 50 KB file pays the floor: 100 KB charge at 2000 sats/MB = 200 sats,
      // dust-bounded to 546. A payment above the floor must be accepted.
      const inObj = { fileSize: 50000, satsPaid: 600 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, true)
    })

    it('should reject a payment below the dust-bounded floor (F5)', async () => {
      // 50 KB file paying the old 100 KB floor (200 sats) is now below both
      // the dust-bounded floor (546) and its 98% tolerance (535).
      const inObj = { fileSize: 50000, satsPaid: 200 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, false)
    })

    it('should accept a payment within the 98% tolerance', async () => {
      // 1 MB (well, 1,000,000 bytes) at 2000 sats/MB requires 2000 sats.
      // 98% of 2000 = 1960 sats must be accepted.
      const inObj = { fileSize: 1000000, satsPaid: 1960 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, true)
    })

    it('should return false if the payment is below the 98% tolerance (F5)', async () => {
      const inObj = { fileSize: 1000000, satsPaid: 1959 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, false)
    })

    it('should return false if no sats were paid to the payout address (F2/F6)', async () => {
      const inObj = { fileSize: 1000000, satsPaid: 0 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, false)
    })

    it('should fail closed if SATS_PER_MB is not configured (F7)', async () => {
      uut.config.satsPerMb = null
      const inObj = { fileSize: 1000, satsPaid: 100000000 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, false)
    })

    it('should fail closed if PAYOUT_ADDRESS is not configured (F7)', async () => {
      uut.config.payoutAddress = null
      const inObj = { fileSize: 1000, satsPaid: 100000000 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, false)
    })

    it('should fail closed if the payout address is unusable (F8)', async () => {
      uut.config.payoutAddress = 'not-an-address'
      const inObj = { fileSize: 1000, satsPaid: 100000000 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, false)
    })

    it('should handle unexpected errors by failing closed', async () => {
      // A non-numeric file size makes the fee math throw.
      const inObj = { fileSize: 'oops', satsPaid: 100000000 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, false)
    })
  })
  describe('#_getCidWithTimeout', () => {
    it('should handle timeout', async () => {
      try {
        // Call fake function
        sandbox.stub(uut, '_getCid').resolves(new Promise((resolve, reject) => {
          setTimeout(() => { resolve(1000) }, 60000 * 5)
        }))
        const clock = sandbox.useFakeTimers() // fake timer
        const uutPromise = uut._getCidWithTimeout({ cid: 'fake-cid' }) // instantiate promise and timeout
        clock.tick(60000 * 5) // force  to trigger timeout into the function
        await uutPromise

        assert.fail('Unexpected code path')
      } catch (error) {
        assert.include(error.message, 'Operation timed out after')
      }
    })
    it('should handle error', async () => {
      try {
        sandbox.stub(uut, '_getCid').rejects(new Error('test error'))
        await uut._getCidWithTimeout({ cid: 'fake-cid' })
        assert.fail('Unexpected code path')
      } catch (error) {
        assert.include(error.message, 'test error')
      }
    })
  })

  describe('#removePinFromTracker', () => {
    it('should remove pin from tracker', async () => {
      uut.pinTracker = { cid: { status: 'pinned' } }
      uut.pinTrackerCnt = 1
      const result = await uut.removePinFromTracker('cid')
      assert.equal(result, true)
      assert.equal(uut.pinTrackerCnt, 0)
      assert.equal(uut.pinTracker.cid, undefined)
    })
    it('should not remove pin from tracker if cid is not in tracker', async () => {
      uut.pinTracker = { cid: 'pinned' }
      uut.pinTrackerCnt = 1
      const result = await uut.removePinFromTracker('cid2')
      assert.equal(result, true)
      assert.equal(uut.pinTracker.cid, 'pinned')
    })
  })
  describe('#pinLocalFile', () => {
    it('should upload a file', async () => {
      const fileMock = {
        originalFilename: 'test.txt',
        size: 100,
        filepath: 'test.txt'
      }
      sandbox.stub(uut.fs, 'createReadStream').returns('content')
      const result = await uut.pinLocalFile({ file: fileMock })

      assert.isObject(result)
      assert.property(result, 'success')
      assert.property(result, 'cid')
    })

    // it('should handle error if file size is too large', async () => {
    //   try {
    //     const fileMock = {
    //       originalFilename: 'test.txt',
    //       size: 100000000 + 1,
    //       filepath: 'test.txt'
    //     }
    //     await uut.pinLocalFile({ file: fileMock })

    //     assert.fail('Unexpected code path')
    //   } catch (error) {
    //     assert.equal(error.message, 'File exceeds max file size of 100000000')
    //   }
    // })

    it('should handle ipfs addFile error', async () => {
      try {
        sandbox.stub(uut.fs, 'createReadStream').returns('content')
        sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'addFile').throws(new Error('ipfs error'))
        const fileMock = {
          originalFilename: 'test.txt',
          size: 1000,
          filepath: 'test.txt'
        }
        await uut.pinLocalFile({ file: fileMock })

        assert.fail('Unexpected code path')
      } catch (error) {
        assert.equal(error.message, 'ipfs error')
      }
    })
    it('should skip error if file is already pinned', async () => {
      sandbox.stub(uut.fs, 'createReadStream').returns('content')
      sandbox.stub(uut.adapters.ipfs.ipfs.pins, 'add').throws(new Error('Already pinned'))
      const fileMock = {
        originalFilename: 'test.txt',
        size: 1000,
        filepath: 'test.txt'
      }
      const result = await uut.pinLocalFile({ file: fileMock })

      assert.isTrue(result.success)
    })
    it('should handle error if file is not pinned', async () => {
      try {
        sandbox.stub(uut.fs, 'createReadStream').returns('content')
        sandbox.stub(uut.adapters.ipfs.ipfs.pins, 'add').throws(new Error('ipfs error'))
        const fileMock = {
          originalFilename: 'test.txt',
          size: 1000,
          filepath: 'test.txt'
        }
        await uut.pinLocalFile({ file: fileMock })

        assert.fail('Unexpected code path')
      } catch (error) {
        assert.equal(error.message, 'ipfs error')
      }
    })
  })
  describe('#downloadCid', () => {
    it('should throw error if cid is not provided', async () => {
      try {
        await uut.downloadCid({})
        assert.fail('Unexpected code path')
      } catch (error) {
        assert.include(error.message, 'CID is undefined')
      }
    })
    it('should download a cid', async () => {
      const result = await uut.downloadCid({ cid: 'fake-cid' })
      assert.isObject(result)
      assert.property(result, 'readStream')
    })
  })
})
