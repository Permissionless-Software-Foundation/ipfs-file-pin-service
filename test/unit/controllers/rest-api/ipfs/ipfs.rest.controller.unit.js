/*
  Unit tests for the REST API handler for the /ipfs endpoints.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Local libraries
import IpfsApiController from '../../../../../src/controllers/rest-api/ipfs/controller.js'
import adapters from '../../../mocks/adapters/index.js'
import UseCasesMock from '../../../mocks/use-cases/index.js'

import { context as mockContext } from '../../../mocks/ctx-mock.js'
let uut
let sandbox
let ctx

describe('#IPFS REST API', () => {
  before(async () => {
  })

  beforeEach(() => {
    const useCases = new UseCasesMock()

    uut = new IpfsApiController({ adapters, useCases })

    sandbox = sinon.createSandbox()

    // Mock the context object.
    ctx = mockContext()
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('should throw an error if adapters are not passed in', () => {
      try {
        uut = new IpfsApiController()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Adapters library required when instantiating /ipfs REST Controller.'
        )
      }
    })

    it('should throw an error if useCases are not passed in', () => {
      try {
        uut = new IpfsApiController({ adapters })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Use Cases library required when instantiating /ipfs REST Controller.'
        )
      }
    })
  })

  describe('#GET /status', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.adapters.ipfs, 'getStatus').rejects(new Error('test error'))

        await uut.getStatus(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.adapters.ipfs, 'getStatus').resolves({ a: 'b' })

      await uut.getStatus(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'status')
      assert.equal(ctx.body.status.a, 'b')
    })
  })

  describe('#POST /peers', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.adapters.ipfs, 'getPeers').rejects(new Error('test error'))

        ctx.request.body = {
          showAll: true
        }

        await uut.getPeers(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.adapters.ipfs, 'getPeers').resolves({ a: 'b' })

      ctx.request.body = {
        showAll: true
      }

      await uut.getPeers(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'peers')
      assert.equal(ctx.body.peers.a, 'b')
    })
  })

  describe('#POST /relays', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.adapters.ipfs, 'getRelays').rejects(new Error('test error'))

        await uut.getRelays(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.adapters.ipfs, 'getRelays').resolves({ a: 'b' })

      await uut.getRelays(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'relays')
      assert.equal(ctx.body.relays.a, 'b')
    })
  })

  describe('#POST /connect', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs, 'connectToPeer').rejects(new Error('test error'))

        ctx.request.body = {
          multiaddr: '/ip4/161.35.99.207/tcp/4001/p2p/12D3KooWDtj9cfj1SKuLbDNKvKRKSsGN8qivq9M8CYpLPDpcD5pu'
        }

        await uut.connect(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs, 'connectToPeer').resolves({ success: true })

      ctx.request.body = {
        multiaddr: '/ip4/161.35.99.207/tcp/4001/p2p/12D3KooWDtj9cfj1SKuLbDNKvKRKSsGN8qivq9M8CYpLPDpcD5pu'
      }

      await uut.connect(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'success')
      assert.equal(ctx.body.success, true)
    })
  })

  describe('#GET /payment-address', () => {
    it('should return the payment address and satsPerMb', async () => {
      await uut.getPaymentAddress(ctx)

      assert.equal(ctx.body.address, 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr')
      assert.equal(ctx.body.satsPerMb, 2000)
    })

    it('should return 503 status when the payment config is unset (fail closed)', async () => {
      try {
        const err = new Error('SATS_PER_MB is not configured.')
        err.status = 503
        sandbox.stub(uut.useCases.ipfs, 'getPaymentAddress').throws(err)

        await uut.getPaymentAddress(ctx)

        assert.fail('Unexpected result')
      } catch (error) {
        assert.equal(error.status, 503)
        assert.include(error.message, 'SATS_PER_MB is not configured.')
      }
    })
  })

  describe('#GET /pool-registry', () => {
    it('should return the epoch list from the use case', async () => {
      const epochs = [{ registryTxid: 'aa'.repeat(32), poolAddress: 'bitcoincash:pzypdf3wv89zy75mvjj4aetn63nq8sc3cufmnkzzjq', validFromHeight: 900000, satsPerMb: 2000 }]
      sandbox.stub(uut.useCases.ipfs, 'getPoolRegistry').resolves({ success: true, epochs })

      await uut.getPoolRegistry(ctx)

      assert.equal(ctx.body.success, true)
      assert.deepEqual(ctx.body.epochs, epochs)
    })

    it('should return 422 status on biz logic error', async () => {
      try {
        sandbox.stub(uut.useCases.ipfs, 'getPoolRegistry').rejects(new Error('test error'))

        await uut.getPoolRegistry(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })
  })

  describe('#POST /pin-claim', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.useCases.ipfs, 'processPinClaim').rejects(new Error('test error'))

        await uut.pinClaim(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        console.log(err)
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'processPinClaim').resolves({ success: true })

      await uut.pinClaim(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'success')
      assert.equal(ctx.body.success, true)
    })
  })

  describe('#POST /pin-status/:cid', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.useCases.ipfs, 'getPinStatus').rejects(new Error('test error'))

        ctx.params = {
          cid: 'fake-cid'
        }

        await uut.pinStatus(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        console.log(err)
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'getPinStatus').resolves({ success: true })

      ctx.params = {
        cid: 'fake-cid'
      }

      await uut.pinStatus(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.property(ctx.body, 'success')
      assert.equal(ctx.body.success, true)
    })
  })

  describe('#GET /pin-by-payment/:txid', () => {
    const TXID =
      '52dd6c80fbdc93c79b2421fe3cb5e610f9ab41da629acc5fdf2943776445f6a9'

    it('should return 200 with the payment document on success', async () => {
      const pin = {
        schemaVersion: 1,
        success: true,
        paymentTxid: TXID,
        proofOfBurnTxid: TXID,
        cid: 'bafkreigdjrcalphehng2fu7wa3ko3z6hzxn3guij3pficgwjjmi74sci44',
        pinStatus: 'pinned',
        pinned: true,
        paid: 546
      }
      sandbox.stub(uut.useCases.ipfs, 'getPinByPayment').resolves(pin)

      ctx.params = { txid: TXID }

      await uut.pinByPayment(ctx)

      assert.equal(ctx.status, 200)
      assert.isTrue(ctx.body.success)
      assert.equal(ctx.body.pinStatus, 'pinned')
      assert.equal(ctx.body.paymentTxid, TXID)
      // No envelope `status` on the pin-service REST route: `pinStatus` is the
      // discriminator (`status` is only added by the JSON-RPC relay envelope).
      assert.notProperty(ctx.body, 'status')
    })

    it('should return 404 as a JSON body when no pin record exists', async () => {
      const err = new Error(`No pin claim is backed by payment txid ${TXID}.`)
      err.status = 404
      sandbox.stub(uut.useCases.ipfs, 'getPinByPayment').rejects(err)

      ctx.params = { txid: TXID }

      await uut.pinByPayment(ctx)

      // Status-then-body ordering regression test: a body-first handler would
      // leave ctx.status at 200.
      assert.equal(ctx.status, 404)
      assert.equal(ctx.body.status, 404)
      assert.equal(ctx.body.error, 'Not Found')
      assert.isFalse(ctx.body.success)
      assert.include(ctx.body.message, TXID)
      assert.equal(ctx.type, 'application/json')
    })

    it('should return 422 as a JSON body for a malformed txid', async () => {
      const err = new Error(
        'txid must be a 64-character hex transaction ID. Received: "abc"'
      )
      err.status = 422
      sandbox.stub(uut.useCases.ipfs, 'getPinByPayment').rejects(err)

      ctx.params = { txid: 'abc' }

      await uut.pinByPayment(ctx)

      assert.equal(ctx.status, 422)
      assert.equal(ctx.body.status, 422)
      assert.equal(ctx.body.error, 'Unprocessable Entity')
      assert.isFalse(ctx.body.success)
      assert.include(ctx.body.message, 'Received: "abc"')
    })

    // handleError() defaults every unstamped error to 422. This route must not:
    // an unreachable database is a server error, not a bad txid.
    for (const [label, makeError] of [
      ['an unstamped error', () => new Error('boom')],
      ['a non-404/422 status', () => Object.assign(new Error('boom'), { status: 418 })]
    ]) {
      it(`should return 500 for ${label}`, async () => {
        sandbox.stub(uut.useCases.ipfs, 'getPinByPayment').rejects(makeError())

        ctx.params = { txid: TXID }

        await uut.pinByPayment(ctx)

        assert.equal(ctx.status, 500)
        assert.equal(ctx.body.status, 500)
        assert.equal(ctx.body.error, 'Internal Server Error')
        assert.isFalse(ctx.body.success)
        assert.equal(ctx.body.message, 'boom')
        assert.equal(ctx.type, 'application/json')
      })
    }
  })

  describe('#GET /download/:cid', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.useCases.ipfs, 'downloadFile').rejects(new Error('test error'))

        ctx.params = {
          cid: 'fake-cid'
        }

        await uut.downloadFile(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        console.log(err)
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'downloadFile').resolves({ filename: 'text.txt', readStream: {} })

      ctx.params = {
        cid: 'fake-cid'
      }

      await uut.downloadFile(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.isObject(ctx.body)
    })
  })

  describe('#GET /pins', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.useCases.ipfs, 'getPinClaims').rejects(new Error('test error'))

        ctx.params = {
          cid: 'fake-cid'
        }

        await uut.getPins(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        console.log(err)
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'getPinClaims').resolves({ success: true, pins: [] })

      ctx.params = {
        cid: 'fake-cid'
      }

      await uut.getPins(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.isObject(ctx.body)
    })
  })
  describe('#GET /view/:cid/:name', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.useCases.ipfs, 'downloadFile').rejects(new Error('test error'))

        ctx.params = {
          cid: 'fake-cid',
          name: 'fake-name'
        }

        await uut.viewFile(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        console.log(err)
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'downloadFile').resolves({ fileName: 'fake-name', readStream: {} })

      ctx.params = {
        cid: 'fake-cid'
      }

      await uut.viewFile(ctx)
      // console.log('ctx.body: ', ctx.body)

      assert.isObject(ctx.body)
    })
  })
  describe('#GET /download-cid/:cid', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.useCases.ipfs, 'downloadCid').throws(new Error('test error'))

        ctx.params = {
          cid: 'fake-cid'
        }

        await uut.downloadCid(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })
    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'downloadCid').resolves({ readStream: {} })

      ctx.params = {
        cid: 'fake-cid'
      }

      await uut.downloadCid(ctx)

      assert.isObject(ctx.body)
    })
  })
  describe('#GET /unprocessed-pins', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        sandbox.stub(uut.useCases.ipfs, 'getUnprocessedPins').throws(new Error('test error'))

        await uut.getUnprocessedPins(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'test error')
      }
    })
    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'getUnprocessedPins').resolves([])

      await uut.getUnprocessedPins(ctx)
      assert.isArray(ctx.body)
    })
  })
  describe('#handleError', () => {
    it('should still throw error if there is no message', () => {
      try {
        const err = {
          status: 404
        }

        uut.handleError(ctx, err)
      } catch (err) {
        assert.include(err.message, 'Not Found')
      }
    })

    it('should throw error with message', () => {
      try {
        const err = {
          status: 422,
          message: 'test error'
        }

        uut.handleError(ctx, err)
      } catch (err) {
        assert.include(err.message, 'test error')
      }
    })
  })

  describe('#getThisNode', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        // Force an error
        // sandbox.stub(uut.adapters.ipfs.ipfsCoordAdapter.ipfsCoord, 'thisNode').rejects(new Error('test error'))
        uut.adapters.ipfs.ipfsCoordAdapter = {}

        ctx.request.body = {}

        await uut.getThisNode(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        // console.log('err: ', err)
        assert.equal(err.status, 422)
        assert.include(err.message, 'Cannot read')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      // sandbox.stub(uut.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs, 'connectToPeer').resolves({ success: true })

      uut.adapters.ipfs.ipfsCoordAdapter = {
        ipfsCoord: {
          thisNode: {}
        }
      }

      ctx.request.body = {}

      await uut.getThisNode(ctx)

      assert.property(ctx.body, 'thisNode')
    })
  })
  describe('#pinLocalFile', () => {
    it('should return 422 status on biz logic error', async () => {
      try {
        await uut.pinLocalFile(ctx)

        assert.fail('Unexpected result')
      } catch (err) {
        assert.equal(err.status, 422)
        assert.include(err.message, 'Cannot read')
      }
    })

    it('should return 200 status on success', async () => {
      // Mock dependencies
      sandbox.stub(uut.useCases.ipfs, 'pinLocalFile').resolves({ success: true, cid: 'cid' })
      ctx.request.files = { file: { originalFilename: 'test.txt', size: 1000, filepath: 'test.txt' } }

      await uut.pinLocalFile(ctx)

      assert.property(ctx.body, 'cid')
    })
  })
})
