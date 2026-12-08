/*
  Unit tests for the REST API handler for the /ipfs endpoints.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Local support libraries
import adapters from '../../../mocks/adapters/index.js'
import UseCasesMock from '../../../mocks/use-cases/index.js'
import IpfsRouter from '../../../../../src/controllers/rest-api/ipfs/index.js'
// const app = require('../../../mocks/app-mock')

import { context as mockContext } from '../../../mocks/ctx-mock.js'

let uut
let sandbox
// let ctx

// const mockContext = require('../../../../unit/mocks/ctx-mock').context

describe('#IPFS-REST-Router', () => {
  // const testUser = {}

  beforeEach(() => {
    const useCases = new UseCasesMock()
    uut = new IpfsRouter({ adapters, useCases })

    sandbox = sinon.createSandbox()

    // Mock the context object.
    // ctx = mockContext()
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('should throw an error if adapters are not passed in', () => {
      try {
        uut = new IpfsRouter()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Adapters library required when instantiating IPFS REST Controller.'
        )
      }
    })

    it('should throw an error if useCases are not passed in', () => {
      try {
        uut = new IpfsRouter({ adapters })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Use Cases library required when instantiating IPFS REST Controller.'
        )
      }
    })
  })

  describe('#attach', () => {
    it('should throw an error if app is not passed in.', () => {
      try {
        uut.attach()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Must pass app object when attaching REST API controllers.'
        )
      }
    })
  })
  describe('#pinLocalFile', () => {
    it('should route to controller', async () => {
      sandbox.stub(uut.validators, 'ensureUser').resolves(true)
      const spy = sandbox.stub(uut.ipfsRESTController, 'pinLocalFile').resolves(true)

      await uut.pinLocalFile()
      assert.isTrue(spy.calledOnce)
    })
  })

  describe('#pin-by-payment route', () => {
    const TXID =
      '52dd6c80fbdc93c79b2421fe3cb5e610f9ab41da629acc5fdf2943776445f6a9'

    it('should register GET /ipfs/pin-by-payment/:txid on the controller', async () => {
      const app = { use: () => {} }

      // Stub before attach(): the router captures the controller method
      // reference when the routes are attached.
      const spy = sandbox.stub(uut.ipfsRESTController, 'pinByPayment').resolves()

      uut.attach(app)

      const layer = uut.router.stack.find(
        (l) => l.path === '/ipfs/pin-by-payment/:txid'
      )
      assert.isOk(layer, 'pin-by-payment route is not registered')
      assert.include(layer.methods, 'GET')

      // Invoke the registered handler with a mock Koa context.
      const ctx = mockContext()
      ctx.params = { txid: TXID }
      await layer.stack[0](ctx, () => {})

      assert.isTrue(spy.calledOnce)
      assert.deepEqual(spy.firstCall.args[0].params, { txid: TXID })
    })
  })
})
