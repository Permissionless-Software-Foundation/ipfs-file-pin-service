/*
  Unit tests for the ipfs Use Case library.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'
import cloneDeep from 'lodash.clonedeep'
import { createHash } from 'crypto'
import * as dagPb from '@ipld/dag-pb'
import { CID } from 'multiformats'

// Local libraries
import IpfsUseCases, { TXID_COLLATION } from '../../../src/use-cases/ipfs.js'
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
      function makePinsMock (store) {
        return class PinsMock {
          constructor (data) {
            Object.assign(this, data)
            if (!Array.isArray(this.claimTxids)) this.claimTxids = []
            if (!Array.isArray(this.pobTxids)) this.pobTxids = []
            this.save = sandbox.stub().resolves(this)
            store.push(this)
          }

          static async findOne (query) {
            return store.find(record => {
              if (typeof query.cid === 'string') return record.cid === query.cid
              if (typeof query.proofOfBurnTxid === 'string') {
                return record.proofOfBurnTxid === query.proofOfBurnTxid
              }
              if (query.proofOfBurnTxid && query.proofOfBurnTxid.$regex) {
                const re = new RegExp(query.proofOfBurnTxid.$regex, query.proofOfBurnTxid.$options || '')
                return record.proofOfBurnTxid && re.test(record.proofOfBurnTxid)
              }
              return false
            }) || null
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
    })

    describe('#claim txid idempotency (C1)', () => {
      const CID_A = inObj.cid
      const CID_B = 'bafybeibnmm4t6vw7xw5v6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv6wv'
      const CLAIM_A = 'aa'.repeat(32)
      const CLAIM_A_UPPER = CLAIM_A.toUpperCase()
      const payment = mockDataLib.paymentValidTxDetails
      const paymentTxid = payment.txid

      // Minimal in-memory stand-in for the Mongoose Pins model. It answers the
      // three lookups processPinClaim() performs: by payment txid (F9), by
      // claim txid (C1) and by CID.
      function makePinsMock (store) {
        return class PinsMock {
          constructor (data) {
            Object.assign(this, data)
            if (!Array.isArray(this.claimTxids)) this.claimTxids = []
            if (!Array.isArray(this.pobTxids)) this.pobTxids = []
            this.save = sandbox.stub().callsFake(async () => this)
            store.push(this)
          }

          static async findOne (query) {
            const matches = (record) => {
              if (typeof query.cid === 'string') return record.cid === query.cid
              if (typeof query.proofOfBurnTxid === 'string') {
                return record.proofOfBurnTxid === query.proofOfBurnTxid
              }
              if (typeof query.claimTxid === 'string') {
                return typeof record.claimTxid === 'string' &&
                  record.claimTxid.toLowerCase() === query.claimTxid.toLowerCase()
              }
              const filter = query.proofOfBurnTxid || query.claimTxid
              if (filter && filter.$regex) {
                const re = new RegExp(filter.$regex, filter.$options || '')
                const field = query.claimTxid ? 'claimTxid' : 'proofOfBurnTxid'
                return typeof record[field] === 'string' && re.test(record[field])
              }
              return false
            }

            return store.find(matches) || null
          }
        }
      }

      function stubWallet (claimsByTxid) {
        const byTxid = new Map(
          Object.entries(claimsByTxid).map(([txid, details]) => [txid.toLowerCase(), details])
        )

        sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()
        sandbox.stub(uut.wallet, 'getTxData').callsFake(async ([txid]) => {
          if (txid.toLowerCase() === paymentTxid.toLowerCase()) return [payment]
          const claimTx = byTxid.get(txid.toLowerCase())
          return claimTx ? [claimTx] : []
        })
        sandbox.stub(uut, 'pinCid').resolves()
      }

      function claim (cid, claimTxid) {
        return makeClaimTxDetails({ paymentTxid, claimTxid, cid })
      }

      let origPins

      beforeEach(() => {
        origPins = uut.adapters.localdb.Pins
      })

      afterEach(() => {
        uut.adapters.localdb.Pins = origPins
      })

      it('should submit the same claim twice and create only one row with an idempotent response', async () => {
        stubWallet({ [CLAIM_A]: claim(CID_A, CLAIM_A) })

        const store = []
        uut.adapters.localdb.Pins = makePinsMock(store)

        const request = { ...inObj, cid: CID_A, claimTxid: CLAIM_A }
        const first = await uut.processPinClaim(request)
        const second = await uut.processPinClaim(request)

        // (a) One claim txid, one row: the retry updated the record in place.
        assert.lengthOf(store, 1)
        assert.equal(store[0].claimTxid, CLAIM_A)
        assert.equal(store[0].cid, CID_A)

        // (b) Idempotent response: the retry returns the same result.
        assert.equal(first.success, true)
        assert.deepEqual(second, first)
      })

      it('should treat a re-cased duplicate claim txid as the same claim', async () => {
        stubWallet({ [CLAIM_A]: claim(CID_A, CLAIM_A) })

        const store = []
        uut.adapters.localdb.Pins = makePinsMock(store)

        const first = await uut.processPinClaim({ ...inObj, cid: CID_A, claimTxid: CLAIM_A })
        assert.equal(first.success, true)

        // BCH txids are case-insensitive hex: re-casing must not mint a row.
        const second = await uut.processPinClaim({ ...inObj, cid: CID_A, claimTxid: CLAIM_A_UPPER })

        assert.equal(second.success, true)
        assert.lengthOf(store, 1)
        assert.equal(store[0].claimTxid, CLAIM_A)
      })

      it('should fail closed when a claim txid is already recorded against another CID', async () => {
        stubWallet({ [CLAIM_A]: claim(CID_A, CLAIM_A) })

        const store = []
        const PinsMock = makePinsMock(store)
        uut.adapters.localdb.Pins = PinsMock

        // A row already holds CLAIM_A for CID_A. Its payment txid differs, so
        // the F9 payment lookup cannot see it: the C1 claim guard must. (The
        // mock constructor pushes the record into the store itself.)
        // eslint-disable-next-line no-new
        new PinsMock({ cid: CID_A, claimTxid: CLAIM_A, proofOfBurnTxid: 'bb'.repeat(32) })

        const result = await uut.processPinClaim({ ...inObj, cid: CID_B, claimTxid: CLAIM_A })

        assert.equal(result.success, false)
        assert.include(result.details, 'C1')
        assert.include(result.details, CLAIM_A)
        assert.include(result.details, CID_A)
        assert.lengthOf(store, 1)
      })

      it('should answer a concurrent duplicate insert idempotently (unique index)', async () => {
        stubWallet({ [CLAIM_A]: claim(CID_A, CLAIM_A) })

        const existing = {
          cid: CID_A,
          claimTxid: CLAIM_A,
          proofOfBurnTxid: paymentTxid,
          validClaim: null,
          dataPinned: false
        }
        let insertFailed = false

        class PinsMock {
          constructor (data) { Object.assign(this, data) }

          async save () {
            insertFailed = true
            const err = new Error('E11000 duplicate key error collection: pins index: claimTxid_unique_ci')
            err.code = 11000
            throw err
          }

          static async findOne (query) {
            // Before the insert attempt nothing is visible (the concurrent
            // writer had not committed); afterwards the winning row is.
            if (query.claimTxid === undefined) return null
            return insertFailed ? existing : null
          }
        }
        uut.adapters.localdb.Pins = PinsMock

        const result = await uut.processPinClaim({ ...inObj, cid: CID_A, claimTxid: CLAIM_A })

        assert.equal(result.success, true)
        assert.include(result.details, 'Pinned new file with CID')
      })

      it('should still rethrow an unrelated save error', async () => {
        stubWallet({ [CLAIM_A]: claim(CID_A, CLAIM_A) })
        sandbox.stub(console, 'error')

        class PinsMock {
          constructor (data) { Object.assign(this, data) }

          async save () { throw new Error('disk on fire') }

          static async findOne () { return null }
        }
        uut.adapters.localdb.Pins = PinsMock

        try {
          await uut.processPinClaim({ ...inObj, cid: CID_A, claimTxid: CLAIM_A })

          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.message, 'disk on fire')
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

  describe('#getPinByPayment', () => {
    const TXID =
      '52dd6c80fbdc93c79b2421fe3cb5e610f9ab41da629acc5fdf2943776445f6a9'
    const CID =
      'bafkreigdjrcalphehng2fu7wa3ko3z6hzxn3guij3pficgwjjmi74sci44'
    const CLAIM_TXID =
      'f7883287aac6eb6e4158b5ccd5032b1c3a94eff2a877d4a7ba1429f595f94bad'

    // In production findOne() returns a Mongoose Query, so the stub has to
    // expose the .collation() link and resolve from there.
    const stubLookup = (doc) => {
      const query = { collation: sandbox.stub().resolves(doc) }
      const findOneStub = sandbox
        .stub(uut.adapters.localdb.Pins, 'findOne')
        .returns(query)

      return { findOneStub, query }
    }

    // A complete pin record, including every field the endpoint must hide.
    const makeRecord = (overrides = {}) => ({
      _id: '674f0f0f0f0f0f0f0f0f0f0f',
      __v: 4,
      proofOfBurnTxid: TXID,
      cid: CID,
      filename: 'c8-paid-trial.txt',
      claimTxid: CLAIM_TXID,
      pobTxDetails: { txid: TXID, vin: [], vout: [] },
      claimTxDetails: { txid: CLAIM_TXID, vin: [], vout: [] },
      paymentKind: 'bch-payment',
      satsPaid: 546,
      payoutAddress: 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr',
      validClaim: true,
      dataPinned: true,
      address: 'bitcoincash:qzm2gcvptzr8kwyauztxep5p2sh5qqawzggdq90tqr',
      recordTime: 1796338242161,
      downloadTries: 2,
      lastDownloadAttempt: 1796338242162,
      nextRetryAt: 0,
      fileSize: 49,
      lighthouseStatus: 'uploaded',
      lighthouseCid: null,
      claimTxids: [CLAIM_TXID],
      pobTxids: [],
      tokensBurned: 0,
      ...overrides
    })

    // Exactly the §2.3 field set for a Phase-1 record (no registry fields).
    const PHASE_ONE_KEYS = [
      'schemaVersion', 'success', 'paymentTxid', 'proofOfBurnTxid', 'cid',
      'filename', 'claimTxid', 'pinStatus', 'validClaim', 'dataPinned',
      'pinned', 'satsPaid', 'paid', 'payoutAddress', 'paymentKind', 'address',
      'fileSize', 'recordTime', 'recordedAt', 'time', 'lighthouseStatus',
      'lighthouseCid', 'downloadLink', 'viewLink'
    ]

    it('should throw a 422 error if the txid is missing or not a string', async () => {
      for (const txid of [undefined, null, '', '   ', 42, {}, []]) {
        try {
          await uut.getPinByPayment({ txid })

          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 422)
          assert.include(err.message, 'txid is required')
        }
      }
    })

    it('should throw a 422 error for a malformed txid', async () => {
      const malformed = [
        'abc',
        TXID.slice(0, 63), // 63 chars
        `${TXID}0`, // 65 chars
        'g'.repeat(64), // not hex
        ' '.repeat(64), // whitespace only
        '-'.repeat(64)
      ]

      for (const txid of malformed) {
        try {
          await uut.getPinByPayment({ txid })

          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 422)
        }
      }
    })

    it('should echo the raw input in the 422 message', async () => {
      try {
        await uut.getPinByPayment({ txid: 'ABC' })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(
          err.message,
          'txid must be a 64-character hex transaction ID. Received: "ABC"'
        )
      }
    })

    it('should trim, lowercase and use the txid collation for the lookup', async () => {
      const { findOneStub, query } = stubLookup(makeRecord())

      await uut.getPinByPayment({ txid: `  ${TXID.toUpperCase()}  ` })

      assert.isTrue(findOneStub.calledOnceWith({ proofOfBurnTxid: TXID }))
      // The index is a collation index; a query without it is a collection scan.
      assert.isTrue(query.collation.calledOnceWith(TXID_COLLATION))
      assert.deepEqual(TXID_COLLATION, { locale: 'en', strength: 2 })
    })

    it('should accept a txid with a trailing space after trimming', async () => {
      stubLookup(makeRecord())

      const result = await uut.getPinByPayment({ txid: `${TXID} ` })

      assert.equal(result.paymentTxid, TXID)
    })

    it('should throw a 404 error when no pin record exists', async () => {
      stubLookup(null)

      try {
        await uut.getPinByPayment({ txid: TXID })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 404)
        assert.include(err.message, TXID)
        assert.include(err.message, 'No pin claim is backed by payment txid')
      }
    })

    it('should return exactly the projected document and no internal fields', async () => {
      stubLookup(makeRecord())

      const result = await uut.getPinByPayment({ txid: TXID })

      assert.deepEqual(Object.keys(result).sort(), [...PHASE_ONE_KEYS].sort())

      // Internal bookkeeping and the raw TX objects must never be exposed.
      for (const key of [
        '_id', '__v', 'pobTxDetails', 'claimTxDetails', 'downloadTries',
        'lastDownloadAttempt', 'nextRetryAt', 'claimTxids', 'pobTxids',
        'tokensBurned'
      ]) {
        assert.notProperty(result, key, `unexpected field: ${key}`)
      }
    })

    it('should alias the requested fields and render recordTime as ISO', async () => {
      stubLookup(makeRecord())

      const result = await uut.getPinByPayment({ txid: TXID })

      assert.equal(result.schemaVersion, 1)
      assert.isTrue(result.success)
      assert.equal(result.paymentTxid, TXID)
      assert.equal(result.proofOfBurnTxid, TXID)
      assert.equal(result.cid, CID)
      assert.equal(result.filename, 'c8-paid-trial.txt')
      assert.equal(result.claimTxid, CLAIM_TXID)
      assert.equal(result.validClaim, true)
      assert.equal(result.dataPinned, true)
      // Aliases requested by the handoff.
      assert.equal(result.pinned, result.dataPinned)
      assert.equal(result.paid, result.satsPaid)
      assert.equal(result.time, result.recordTime)
      assert.equal(result.satsPaid, 546)
      assert.equal(result.paymentKind, 'bch-payment')
      assert.equal(result.fileSize, 49)
      assert.equal(
        result.recordedAt,
        new Date(1796338242161).toISOString()
      )
      assert.equal(result.lighthouseStatus, 'uploaded')
      assert.isNull(result.lighthouseCid)
    })

    // §2.4 discriminator table. `validClaim: false` wins over `dataPinned`.
    const pinStatusTable = [
      [{ validClaim: true, dataPinned: true }, 'pinned'],
      [{ validClaim: true, dataPinned: false }, 'awaiting-pin'],
      [{ validClaim: null, dataPinned: true }, 'pending'],
      [{ validClaim: null, dataPinned: false }, 'pending'],
      [{ validClaim: false, dataPinned: true }, 'rejected'],
      [{ validClaim: false, dataPinned: false }, 'rejected']
    ]

    for (const [overrides, expected] of pinStatusTable) {
      it(`should map validClaim=${overrides.validClaim} dataPinned=${overrides.dataPinned} to ${expected}`, async () => {
        stubLookup(makeRecord(overrides))

        const result = await uut.getPinByPayment({ txid: TXID })

        assert.equal(result.pinStatus, expected)
      })
    }

    it('should include registry-tier provenance when the record has it', async () => {
      stubLookup(makeRecord({
        paymentKind: 'bch-pool',
        registryTxid: 'aa'.repeat(32),
        epochValidFromHeight: 812345,
        epochSatsPerMb: 2000
      }))

      const result = await uut.getPinByPayment({ txid: TXID })

      assert.equal(result.registryTxid, 'aa'.repeat(32))
      assert.equal(result.epochValidFromHeight, 812345)
      assert.equal(result.epochSatsPerMb, 2000)
    })

    it('should omit registry-tier fields for a Phase-1 record', async () => {
      stubLookup(makeRecord())

      const result = await uut.getPinByPayment({ txid: TXID })

      assert.notProperty(result, 'registryTxid')
      assert.notProperty(result, 'epochValidFromHeight')
      assert.notProperty(result, 'epochSatsPerMb')
    })

    it('should build download and view links from config.domainName', async () => {
      stubLookup(makeRecord())

      const result = await uut.getPinByPayment({ txid: TXID })

      assert.equal(
        result.downloadLink,
        `${config.domainName}/ipfs/download/${CID}`
      )
      assert.equal(result.viewLink, `${config.domainName}/ipfs/view/${CID}`)
    })

    it('should accept a Mongoose document via toObject()', async () => {
      const record = makeRecord()
      stubLookup({
        _doc: record,
        toObject () {
          return record
        }
      })

      const result = await uut.getPinByPayment({ txid: TXID })

      assert.equal(result.cid, CID)
    })

    it('should rethrow an unexpected database error', async () => {
      sandbox
        .stub(uut.adapters.localdb.Pins, 'findOne')
        .throws(new Error('boom'))

      try {
        await uut.getPinByPayment({ txid: TXID })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.message, 'boom')
        assert.notProperty(err, 'status')
      }
    })
  })

  describe('#getPinByClaim', () => {
    const PAYMENT_TXID =
      '52dd6c80fbdc93c79b2421fe3cb5e610f9ab41da629acc5fdf2943776445f6a9'
    const CLAIM_TXID =
      'f7883287aac6eb6e4158b5ccd5032b1c3a94eff2a877d4a7ba1429f595f94bad'
    const CID =
      'bafkreigdjrcalphehng2fu7wa3ko3z6hzxn3guij3pficgwjjmi74sci44'

    // In production findOne() returns a Mongoose Query, so the stub has to
    // expose the .collation() link and resolve from there.
    const stubLookup = (doc) => {
      const query = { collation: sandbox.stub().resolves(doc) }
      const findOneStub = sandbox
        .stub(uut.adapters.localdb.Pins, 'findOne')
        .returns(query)

      return { findOneStub, query }
    }

    const makeRecord = (overrides = {}) => ({
      proofOfBurnTxid: PAYMENT_TXID,
      cid: CID,
      filename: 'c8-paid-trial.txt',
      claimTxid: CLAIM_TXID,
      validClaim: true,
      dataPinned: true,
      satsPaid: 546,
      payoutAddress: 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr',
      paymentKind: 'bch-payment',
      fileSize: 49,
      recordTime: 1796338242161,
      ...overrides
    })

    it('should look up the pin by exact claim txid with the txid collation', async () => {
      const { findOneStub, query } = stubLookup(makeRecord())

      const result = await uut.getPinByClaim({ txid: `  ${CLAIM_TXID.toUpperCase()}  ` })

      assert.isTrue(findOneStub.calledOnceWith({ claimTxid: CLAIM_TXID }))
      assert.isTrue(query.collation.calledOnceWith(TXID_COLLATION))
      assert.equal(result.claimTxid, CLAIM_TXID)
      assert.equal(result.paymentTxid, PAYMENT_TXID)
      assert.equal(result.cid, CID)
      assert.equal(result.pinStatus, 'pinned')
    })

    it('should throw a 422 error if the txid is missing or not a string', async () => {
      for (const txid of [undefined, null, '', '   ', 42, {}, []]) {
        try {
          await uut.getPinByClaim({ txid })

          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 422)
          assert.include(err.message, 'txid is required')
        }
      }
    })

    it('should throw a 422 error for a malformed txid', async () => {
      const malformed = [
        'abc',
        CLAIM_TXID.slice(0, 63),
        `${CLAIM_TXID}0`,
        'g'.repeat(64)
      ]

      for (const txid of malformed) {
        try {
          await uut.getPinByClaim({ txid })

          assert.fail('Unexpected code path')
        } catch (err) {
          assert.equal(err.status, 422)
        }
      }
    })

    it('should throw a 404 error when no pin record has the claim txid', async () => {
      stubLookup(null)

      try {
        await uut.getPinByClaim({ txid: CLAIM_TXID })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 404)
        assert.include(err.message, CLAIM_TXID)
        assert.include(err.message, 'No pin claim has claim txid')
      }
    })

    it('should rethrow an unexpected database error', async () => {
      sandbox
        .stub(uut.adapters.localdb.Pins, 'findOne')
        .throws(new Error('boom'))

      try {
        await uut.getPinByClaim({ txid: CLAIM_TXID })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.message, 'boom')
        assert.notProperty(err, 'status')
      }
    })
  })

  describe('#hasBlock', () => {
    const ROOT_CID = 'bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq'
    const RAW_CID_1 = 'bafkreigdjrcalphehng2fu7wa3ko3z6hzxn3guij3pficgwjjmi74sci44'
    const RAW_CID_2 = 'bafkreigpum2rybhf6c242fo6r6s4wezdo7i2r4fq6mm3yrmahaa3dwp6p4'
    const NONCE = '9f2c4a1e5b7d3c20'

    // The proof is defined as sha256(nonce || block_1 || ... || block_N), with
    // the nonce hashed as its UTF-8 bytes.
    const sha256Hex = (nonce, blocks) => {
      const hash = createHash('sha256')
      hash.update(Buffer.from(nonce))
      for (const block of blocks) hash.update(Buffer.from(block))
      return hash.digest('hex')
    }

    // Stub the helia blockstore with an explicit CID -> block bytes map.
    const stubBlockstore = (blocksByCid) => {
      return sandbox
        .stub(uut.adapters.ipfs.ipfs.blockstore, 'get')
        .callsFake(async (cid) => {
          const block = blocksByCid[cid.toString()]
          if (!block) throw new Error(`block not found: ${cid}`)
          return block
        })
    }

    it('should prove possession of a pinned single-block file', async () => {
      const block = Uint8Array.from([0xde, 0xad, 0xbe, 0xef])
      const getStub = stubBlockstore({ [RAW_CID_1]: block })

      const result = await uut.hasBlock({ cid: RAW_CID_1, nonce: NONCE })

      assert.equal(result.has, true)
      assert.equal(result.blockCount, 1)
      assert.equal(result.proof, sha256Hex(NONCE, [block]))
      assert.match(result.proof, /^[0-9a-f]{64}$/)

      // The read must be offline: a network fetch would prove nothing about
      // local possession.
      assert.isTrue(getStub.calledOnce)
      assert.deepEqual(getStub.firstCall.args[1], { offline: true })

      // Only the hash leaves the node - never the raw bytes.
      assert.deepEqual(Object.keys(result).sort(), ['blockCount', 'has', 'proof'])
      assert.notInclude(result.proof, Buffer.from(block).toString('hex'))
    })

    it('should hash a multi-block DAG root first, depth-first', async () => {
      const leaf1 = Uint8Array.from([0x01, 0x02, 0x03])
      const leaf2 = Uint8Array.from([0x04, 0x05, 0x06])
      const root = dagPb.encode({
        Data: new Uint8Array([0x08, 0x02]), // UnixFS 'File'
        Links: [
          { Hash: CID.parse(RAW_CID_1), Tsize: leaf1.length },
          { Hash: CID.parse(RAW_CID_2), Tsize: leaf2.length }
        ]
      })
      stubBlockstore({
        [ROOT_CID]: root,
        [RAW_CID_1]: leaf1,
        [RAW_CID_2]: leaf2
      })

      const result = await uut.hasBlock({ cid: ROOT_CID, nonce: NONCE })

      assert.equal(result.has, true)
      assert.equal(result.blockCount, 3)
      // Root block, then the leaves in DAG link order.
      assert.equal(result.proof, sha256Hex(NONCE, [root, leaf1, leaf2]))
      assert.notInclude(result.proof, Buffer.from(root).toString('hex'))
      assert.notInclude(result.proof, Buffer.from(leaf1).toString('hex'))
    })

    it('should return has:false (and no proof) for a CID that is not pinned locally', async () => {
      stubBlockstore({})

      const result = await uut.hasBlock({ cid: RAW_CID_1, nonce: NONCE })

      assert.deepEqual(result, { has: false })
      assert.notProperty(result, 'proof')
      assert.notProperty(result, 'blockCount')
    })

    it('should return has:false when a DAG block is missing (partial file)', async () => {
      const leaf1 = Uint8Array.from([0x01, 0x02, 0x03])
      const root = dagPb.encode({
        Data: new Uint8Array([0x08, 0x02]),
        Links: [
          { Hash: CID.parse(RAW_CID_1), Tsize: leaf1.length },
          { Hash: CID.parse(RAW_CID_2), Tsize: 3 }
        ]
      })
      // Only the root and the first leaf are stored.
      stubBlockstore({ [ROOT_CID]: root, [RAW_CID_1]: leaf1 })

      const result = await uut.hasBlock({ cid: ROOT_CID, nonce: NONCE })

      assert.deepEqual(result, { has: false })
    })

    it('should degrade to has:false when the blockstore throws', async () => {
      sandbox
        .stub(uut.adapters.ipfs.ipfs.blockstore, 'get')
        .rejects(new Error('blockstore unavailable'))

      const result = await uut.hasBlock({ cid: RAW_CID_1, nonce: NONCE })

      assert.deepEqual(result, { has: false })
    })

    it('should reject with 422 when cid is missing', async () => {
      try {
        await uut.hasBlock({ nonce: NONCE })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.equal(err.message, 'cid is required.')
      }
    })

    it('should reject with 422 when nonce is missing', async () => {
      try {
        await uut.hasBlock({ cid: RAW_CID_1 })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.equal(err.message, 'nonce is required.')
      }
    })

    it('should reject with 422 when the nonce is longer than 256 characters', async () => {
      const getStub = stubBlockstore({ [RAW_CID_1]: Uint8Array.from([0x01]) })

      try {
        await uut.hasBlock({ cid: RAW_CID_1, nonce: 'a'.repeat(257) })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'at most 256 characters')
        assert.isTrue(getStub.notCalled)
      }
    })

    it('should reject with 422 when cid is not a valid CID', async () => {
      try {
        await uut.hasBlock({ cid: 'not-a-cid', nonce: NONCE })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'not a valid CID')
      }
    })

    it('should reject with 422 when the DAG exceeds the block cap', async () => {
      // A self-referential dag-pb node makes the walk run until the cap stops it.
      const loop = dagPb.encode({
        Data: new Uint8Array([0x08, 0x02]),
        Links: [{ Hash: CID.parse(ROOT_CID), Tsize: 1 }]
      })
      stubBlockstore({ [ROOT_CID]: loop })

      try {
        await uut.hasBlock({ cid: ROOT_CID, nonce: NONCE })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'more than')
      }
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

    it('should return true when the BCH payment covers the flat minimum payment', async () => {
      // 50 KB file: 100 KB of metered price at 2000 sats/MB would be 200 sats,
      // but the flat 4,000-sat minimum payment sets the quote. A payment at
      // the minimum must be accepted.
      const inObj = { fileSize: 50000, satsPaid: 4000 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, true)
    })

    it('should reject a payment below the flat minimum payment (F5)', async () => {
      // 50 KB file paying the old 100 KB/dust floor (546 sats) is below the
      // 4,000-sat minimum payment (and its 98% tolerance).
      const inObj = { fileSize: 50000, satsPaid: 546 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, false)
    })

    it('should accept a payment within the 98% tolerance', async () => {
      // 1,000,000 bytes at 2000 sats/MB requires 4,000 sats (the flat minimum
      // payment), so the tolerance floor stays at 4,000. At 5700 sats/MB the
      // requirement is 5,700 and 98% (5,586 sats) is accepted.
      uut.config.satsPerMb = 5700
      const inObj = { fileSize: 1000000, satsPaid: 5586 }

      const result = await uut.validateSizeAndPayment(inObj)
      assert.equal(result, true)
    })

    it('should return false if the payment is below the 98% tolerance (F5)', async () => {
      uut.config.satsPerMb = 5700
      const inObj = { fileSize: 1000000, satsPaid: 5585 }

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
