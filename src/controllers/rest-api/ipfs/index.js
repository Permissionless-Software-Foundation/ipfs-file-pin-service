/*
  REST API library for the /ipfs route.
*/

// Public npm libraries.
import Router from 'koa-router'

// Local libraries.
import IPFSRESTControllerLib from './controller.js'
import Validators from '../middleware/validators.js'

// let _this

class IpfsRouter {
  constructor (localConfig = {}) {
    // Dependency Injection.
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of Adapters library required when instantiating IPFS REST Controller.'
      )
    }
    this.useCases = localConfig.useCases
    if (!this.useCases) {
      throw new Error(
        'Instance of Use Cases library required when instantiating IPFS REST Controller.'
      )
    }

    const dependencies = {
      adapters: this.adapters,
      useCases: this.useCases
    }

    // Encapsulate dependencies.
    this.ipfsRESTController = new IPFSRESTControllerLib(dependencies)
    this.validators = new Validators()

    // Instantiate the router and set the base route.
    const baseUrl = '/ipfs'
    this.router = new Router({ prefix: baseUrl })

    this.pinLocalFile = this.pinLocalFile.bind(this)

    // _this = this
  }

  attach (app) {
    if (!app) {
      throw new Error(
        'Must pass app object when attaching REST API controllers.'
      )
    }

    // Define the routes and attach the controller.
    this.router.get('/', this.ipfsRESTController.getStatus)
    this.router.post('/peers', this.ipfsRESTController.getPeers)
    this.router.post('/relays', this.ipfsRESTController.getRelays)
    this.router.post('/connect', this.ipfsRESTController.connect)
    this.router.post('/pin-claim', this.ipfsRESTController.pinClaim)
    this.router.get('/payment-address', this.ipfsRESTController.getPaymentAddress)
    this.router.get('/pool-registry', this.ipfsRESTController.getPoolRegistry)
    this.router.post('/pin-local-file', this.pinLocalFile)
    this.router.get('/pin-status/:cid', this.ipfsRESTController.pinStatus)
    this.router.get('/pin-by-payment/:txid', this.ipfsRESTController.pinByPayment)
    this.router.get('/download/:cid', this.ipfsRESTController.downloadFile)
    this.router.get('/download/:cid/:name', this.ipfsRESTController.downloadFile)
    this.router.get('/node', this.ipfsRESTController.getThisNode)
    this.router.get('/view/:cid', this.ipfsRESTController.viewFile)
    this.router.get('/view/:cid/:name', this.ipfsRESTController.viewFile)
    this.router.get('/pins/:page', this.ipfsRESTController.getPins)
    this.router.get('/unprocessed-pins', this.ipfsRESTController.getUnprocessedPins)
    this.router.get('/download-cid/:cid', this.ipfsRESTController.downloadCid)

    // Attach the Controller routes to the Koa app.
    app.use(this.router.routes())
    app.use(this.router.allowedMethods())
  }

  async pinLocalFile (ctx, next) {
    await this.validators.ensureUser(ctx, next)
    await this.ipfsRESTController.pinLocalFile(ctx)
  }
}

// module.exports = BchRouter
export default IpfsRouter
