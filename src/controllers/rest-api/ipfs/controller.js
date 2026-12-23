/*
  REST API Controller library for the /ipfs route
*/

// Global npm libraries
import mime from 'mime-types'

// Local libraries
import wlogger from '../../../adapters/wlogger.js'

class IpfsRESTControllerLib {
  constructor (localConfig = {}) {
    // Dependency Injection.
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of Adapters library required when instantiating /ipfs REST Controller.'
      )
    }
    this.useCases = localConfig.useCases
    if (!this.useCases) {
      throw new Error(
        'Instance of Use Cases library required when instantiating /ipfs REST Controller.'
      )
    }

    // Encapsulate dependencies
    // this.UserModel = this.adapters.localdb.Users
    // this.userUseCases = this.useCases.user
    this.mime = mime

    // Bind 'this' object to all subfunctions
    this.getStatus = this.getStatus.bind(this)
    this.getPeers = this.getPeers.bind(this)
    this.getRelays = this.getRelays.bind(this)
    this.handleError = this.handleError.bind(this)
    this.connect = this.connect.bind(this)
    this.pinClaim = this.pinClaim.bind(this)
    this.pinByPayment = this.pinByPayment.bind(this)
    this.getPaymentAddress = this.getPaymentAddress.bind(this)
    this.getPoolRegistry = this.getPoolRegistry.bind(this)
    this.pinStatus = this.pinStatus.bind(this)
    this.downloadFile = this.downloadFile.bind(this)
    this.getThisNode = this.getThisNode.bind(this)
    this.viewFile = this.viewFile.bind(this)
    this.getPins = this.getPins.bind(this)
    this.getUnprocessedPins = this.getUnprocessedPins.bind(this)
    this.pinLocalFile = this.pinLocalFile.bind(this)
    this.downloadCid = this.downloadCid.bind(this)
  }

  /**
   * @api {get} /ipfs Get status on IPFS infrastructure
   * @apiPermission public
   * @apiName GetIpfsStatus
   * @apiGroup REST IPFS
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET localhost:5031/ipfs
   *
   */
  async getStatus (ctx) {
    try {
      const status = await this.adapters.ipfs.getStatus()

      ctx.body = { status }
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getStatus(): ')
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/peers Get information on IPFS peers this node is connected to
   * @apiPermission public
   * @apiName GetIpfsPeers
   * @apiGroup REST IPFS
   *
   * @apiParam {Boolean} [showAll=false] Whether to include detailed peer data
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X POST localhost:5001/ipfs/peers \
   *   -d '{"showAll": false}'
   *
   * @apiSuccess {Object[]} peers Array of peer objects
   * @apiSuccess {String} peers[].peer Peer ID
   * @apiSuccess {String} peers[].name Peer name
   * @apiSuccess {String} peers[].protocol Protocol used by the peer
   * @apiSuccess {String} peers[].version Peer version
   * @apiSuccess {String} peers[].connectionAddr Connection address
   * @apiSuccess {Object} [peers[].peerData] Detailed peer data (when showAll=true)
   */
  async getPeers (ctx) {
    try {
      const showAll = ctx.request.body.showAll

      const peers = await this.adapters.ipfs.getPeers(showAll)

      ctx.body = { peers }
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getPeers(): ')
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/relays Get data about the known Circuit Relays
   * @apiPermission public
   * @apiName GetIpfsRelays
   * @apiGroup REST IPFS
   *
   * @apiDescription Returns information about Circuit Relays, both v1 and v2, that this node knows about. V2 relays are hydrated with peer data from the connected peers list.
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X POST localhost:5001/ipfs/relays
   *
   * @apiSuccess {Object} relays Object containing relay information
   * @apiSuccess {Object[]} relays.v2Relays Array of v2 Circuit Relay objects
   * @apiSuccess {String} relays.v2Relays[].ipfsId IPFS ID of the relay
   * @apiSuccess {String} relays.v2Relays[].name Name of the relay (hydrated from peer data)
   * @apiSuccess {String} relays.v2Relays[].description Description of the relay (hydrated from peer data)
   * @apiSuccess {Object[]} relays.v1Relays Array of v1 Circuit Relay configurations
   */
  // Get data about the known Circuit Relays. Hydrate with data from peers list.
  async getRelays (ctx) {
    try {
      const relays = await this.adapters.ipfs.getRelays()

      ctx.body = { relays }
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getRelays(): ')
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/connect Connect to a specific IPFS peer
   * @apiPermission public
   * @apiName ConnectToIpfsPeer
   * @apiGroup REST IPFS
   *
   * @apiDescription Attempts to establish a connection to a specific IPFS peer using the provided multiaddr. Optionally returns detailed information about the connection.
   *
   * @apiParam {String} multiaddr Multiaddress of the peer to connect to (required)
   * @apiParam {Boolean} [getDetails=false] Whether to return detailed connection information
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X POST localhost:5001/ipfs/connect \
   *   -d '{"multiaddr": "/ip4/161.35.99.207/tcp/4001/p2p/12D3KooWDtj9cfj1SKuLbDNKvKRKSsGN8qivq9M8CYpLPDpcD5pu", "getDetails": false}'
   *
   * @apiSuccess {Boolean} success Indicates whether the connection attempt was successful
   * @apiSuccess {Object} [details] Additional connection details (when getDetails=true)
   */
  async connect (ctx) {
    try {
      const multiaddr = ctx.request.body.multiaddr
      const getDetails = ctx.request.body.getDetails

      // console.log('this.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs: ', this.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs)
      const result = await this.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs.connectToPeer({ multiaddr, getDetails })
      // console.log('result: ', result)

      ctx.body = result
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/connect():', err)
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {get} /ipfs/payment-address Get the BCH address and rate to pay for a pin
   * @apiPermission public
   * @apiName GetPaymentAddress
   * @apiGroup REST IPFS
   *
   * @apiDescription Returns the payout address and the sats-per-MB rate that a
   * client must pay before submitting a Pin Claim (PS010 v2.0.0 §6, step 1).
   *
   * When the opt-in pool registry is configured, the values come from the
   * current registry epoch and also include validFromHeight and registryTxid.
   * Without a registry this is the Phase-1 static config and returns only
   * address and satsPerMb. Both paths fail closed (HTTP 503) instead of
   * guessing an address or rate.
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET localhost:5031/ipfs/payment-address
   *
   * @apiSuccess {String} address BCH address to pay.
   * @apiSuccess {Number} satsPerMb Price in satoshis per MB per year.
   * @apiSuccess {Number} [validFromHeight] First block height of the epoch (registry only).
   * @apiSuccess {String} [registryTxid] Announcement txid of the epoch (registry only).
   *
   * @apiSuccessExample {json} Success-Response:
   *     HTTP/1.1 200 OK
   *     {
   *       "address": "bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr",
   *       "satsPerMb": 2000
   *     }
   *
   * @apiError ServiceUnavailable The payout address, rate or registry epoch is not usable.
   */
  async getPaymentAddress (ctx) {
    try {
      const paymentAddress = await this.useCases.ipfs.getPaymentAddress()

      ctx.body = paymentAddress
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getPaymentAddress():', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {get} /ipfs/pool-registry Get the append-only pool-registry epochs
   * @apiPermission public
   * @apiName GetPoolRegistry
   * @apiGroup REST IPFS
   *
   * @apiDescription Ops endpoint returning the accepted PSP1 announcement
   * epochs, oldest first. When the registry is not configured this returns an
   * empty list, not an error.
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET localhost:5031/ipfs/pool-registry
   *
   * @apiSuccess {Boolean} success Always true.
   * @apiSuccess {Number} lastSyncAt Epoch ms of the last successful sync (0 = never).
   * @apiSuccess {Boolean} lastSyncOk Whether the most recent sync attempt succeeded.
   * @apiSuccess {String|null} lastError Error from the most recent failed sync, if any.
   * @apiSuccess {Number} maxStalenessMs Bound after which validation fails closed.
   * @apiSuccess {Object[]} epochs Registry epochs, oldest epoch first.
   * @apiSuccess {String} epochs[].registryTxid Announcement txid ('seed' for the bootstrap row).
   * @apiSuccess {Boolean} epochs[].isSeed True for the synthetic bootstrap row.
   * @apiSuccess {String} epochs[].poolAddress Pool deposit address for the epoch.
   * @apiSuccess {Number} epochs[].validFromHeight Inclusive first block height.
   * @apiSuccess {Number} epochs[].satsPerMb Rate for claims in this epoch.
   * @apiSuccess {String} epochs[].prevRegistryTxid Previous announcement txid.
   * @apiSuccess {Number} epochs[].height Announcement block height.
   *
   * @apiSuccessExample {json} Success-Response:
   *     HTTP/1.1 200 OK
   *     {
   *       "success": true,
   *       "epochs": []
   *     }
   */
  async getPoolRegistry (ctx) {
    try {
      const registry = await this.useCases.ipfs.getPoolRegistry()

      ctx.body = registry
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getPoolRegistry():', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/pin-claim Submit a Pin Claim for evaluation
   * @apiName PinClaim
   * @apiGroup IPFS
   * @apiDescription This endpoint is called by psf-slp-indexer when it detects a new Pin Claim
   * on the blockchain. It passes the Claim information to this endpoint for
   * validation and processing.
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X POST -d '{ "proofOfBurnTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c", "cid": "bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq", "claimTxid": "c71e2f2cdf8658d90c61ac6183b8ffeeb359779807b317386044705d8352f0f2", "filename": "mutable-67ccefcca67097473e78ca10.json", "address": "bitcoincash:qqs2wrahl6azn9qdyrmp9ygeejqvzr8ruv7e9m30fr" }' http://localhost:5031/ipfs/pin-claim
   *
   * @apiParam {String} proofOfBurnTxid Payment Transaction ID (the BCH payment
   * to the payout address, per PS010 v2.0.0). This is the payment txid; the
   * field name is retained for wire stability (PS010 §5.2).
   * @apiParam {String} cid CID of the file to be pinned.
   * @apiParam {String} claimTxid Claim Transaction ID.
   * @apiParam {String} filename Filename of the file to be pinned.
   * @apiParam {String} address Address of the user submitting the claim.
   *
   * @apiSuccessExample {json} Success-Response:
   *     HTTP/1.1 200 OK
   *     {
   *
   *        success:true
   *
   *     }
   *
   * @apiError UnprocessableEntity Missing required parameters
   *
   * @apiErrorExample {json} Error-Response:
   *     HTTP/1.1 422 Unprocessable Entity
   *     {
   *       "status": 422,
   *       "error": "Unprocessable Entity"
   *     }
   */
  async pinClaim (ctx) {
    try {
      const body = ctx.request.body
      console.log('pinClaim() body: ', body)

      const result = await this.useCases.ipfs.processPinClaim(body)

      ctx.body = result
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/pinClaim():', err)
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  // Check on the status of a pin request.
  async pinStatus (ctx) {
    try {
      const cid = ctx.params.cid

      const status = await this.useCases.ipfs.getPinStatus({ cid })

      ctx.body = status
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/pinStatus():', err)
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {get} /ipfs/pin-by-payment/:txid Get the pin claim backed by a payment txid
   * @apiPermission public
   * @apiName PinByPayment
   * @apiGroup REST IPFS
   *
   * @apiDescription Returns a projected, versioned document for the pin claim
   * whose BCH payment txid matches the `txid` path parameter. The txid is
   * trimmed and lowercased before validation, so a checksum-less uppercase
   * txid resolves too. Internal bookkeeping and the raw payment/claim TX
   * objects are never included.
   *
   * @apiParam {String} txid 64-character hex BCH payment txid (required)
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET localhost:5031/ipfs/pin-by-payment/52dd6c80fbdc93c79b2421fe3cb5e610f9ab41da629acc5fdf2943776445f6a9
   *
   * @apiSuccess {Number} schemaVersion Document schema version (always 1)
   * @apiSuccess {String} paymentTxid The BCH payment txid that bought the pin
   * @apiSuccess {String} proofOfBurnTxid Same value (frozen wire/DB key)
   * @apiSuccess {String} pinStatus pinned | awaiting-pin | pending | rejected
   * @apiSuccess {Boolean} pinned Alias of dataPinned
   * @apiSuccess {Number} paid Alias of satsPaid
   * @apiSuccess {String} recordedAt recordTime as an ISO 8601 UTC string
   *
   * @apiSuccessExample {json} Success-Response:
   *     HTTP/1.1 200 OK
   *     {
   *       "schemaVersion": 1,
   *       "success": true,
   *       "paymentTxid": "52dd6c80fbdc93c79b2421fe3cb5e610f9ab41da629acc5fdf2943776445f6a9",
   *       "cid": "bafkreigdjrcalphehng2fu7wa3ko3z6hzxn3guij3pficgwjjmi74sci44",
   *       "pinStatus": "pinned",
   *       "pinned": true,
   *       "paid": 4000
   *     }
   *
   * @apiError UnprocessableEntity txid is not a 64-character hex string
   * @apiError NotFound No pin claim is backed by this payment txid
   * @apiError InternalServerError Unexpected server error
   *
   * @apiErrorExample {json} Error-Response:
   *     HTTP/1.1 404 Not Found
   *     {
   *       "success": false,
   *       "status": 404,
   *       "error": "Not Found",
   *       "message": "No pin claim is backed by payment txid <txid>."
   *     }
   */
  // Look up the pin claim that a BCH payment txid bought.
  //
  // This deliberately does not use handleError(): that defaults every unstamped
  // error to 422, which would report an unreachable database as "your txid is
  // unprocessable". Errors are returned as JSON objects so a `curl | jq` client
  // never has to special-case an error body.
  async pinByPayment (ctx) {
    try {
      const { txid } = ctx.params

      const pin = await this.useCases.ipfs.getPinByPayment({ txid })

      ctx.body = pin
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/pinByPayment():', err)

      const status = err.status === 404 || err.status === 422 ? err.status : 500
      const errorName = {
        404: 'Not Found',
        422: 'Unprocessable Entity',
        500: 'Internal Server Error'
      }

      // Set the status *before* the body: Koa's body setter assigns 200 unless
      // an explicit status was set first.
      ctx.status = status
      ctx.body = {
        success: false,
        status,
        error: errorName[status],
        message: err.message
      }
    }
  }

  // Download a file identified by CID, which is pinned to this node.
  // This function will hopefully be phased out by an IPFS Gateway once such
  // functionality has been developed for Helia. At the moment, nothing exists,
  // so I had to create my own way for downloading pinned files of HTTP.
  async downloadFile (ctx) {
    try {
      const { cid, name } = ctx.params

      const { filename, readStream } = await this.useCases.ipfs.downloadFile({ cid, name })

      ctx.body = readStream
      ctx.attachment(filename)
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/downloadFile():', err)
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  // Try to download a random CID.
  // This is used to try to download any random CID. It is not restricted to
  // Pin Claims. This can be used to download CIDs from other nodes on the
  // network that have a file privately pinned.
  async downloadCid (ctx) {
    try {
      const { cid } = ctx.params

      const { readStream } = await this.useCases.ipfs.downloadCid({ cid })

      ctx.body = readStream
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/downloadCid():', err)
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {get} /ipfs/node Get a copy of the thisNode object from helia-coord
   * @apiPermission public
   * @apiName GetThisNode
   * @apiGroup REST IPFS
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET localhost:5031/ipfs/node
   *
   */
  async getThisNode (ctx) {
    try {
      const thisNode = this.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.thisNode

      ctx.body = { thisNode }
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getThisNode(): ')
      this.handleError(ctx, err)
    }
  }

  async viewFile (ctx) {
    try {
      const { cid, name } = ctx.params

      // const file = await this.adapters.ipfs.ipfs.blockstore.get(cid)
      // return file

      // const cid = ctx.params.cid

      const { filename, readStream } = await this.useCases.ipfs.downloadFile({ cid, name, listDir: true })

      // ctx.body = ctx.req.pipe(readStream)

      // Lookup the mime type from the filename.
      const contentType = mime.lookup(filename)

      ctx.set('Content-Type', contentType)
      ctx.set(
        'Content-Disposition',
        // 'inline; filename="' + filename + '"'
        `inline; filename="${filename}"`
      )
      ctx.body = readStream
    } catch (err) {
      // wlogger.error('Error in ipfs/controller.js/viewFile(): ', err)
      console.log('Error in ipfs/controller.js/viewFile(): ', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {get} /ipfs/pins/:page Get metadata on pinned items
   * @apiPermission public
   * @apiName GetPins
   * @apiGroup REST IPFS
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET localhost:5031/ipfs/pins/1
   *
   */
  // Get a paginated list of the latest pin claims.
  async getPins (ctx) {
    try {
      const { page } = ctx.params

      const pins = await this.useCases.ipfs.getPinClaims({ page })

      ctx.body = pins
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getPins(): ', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {get} /ipfs/unprocessed-pins Get unprocessed pin claims
   * @apiPermission public
   * @apiName GetUnprocessedPins
   * @apiGroup REST IPFS
   * @apiDescription Returns an array of pins that have a validClaim property of null.
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET localhost:5031/ipfs/unprocessed-pins
   *
   */
  async getUnprocessedPins (ctx) {
    try {
      const pins = await this.useCases.ipfs.getUnprocessedPins()

      ctx.body = pins
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getUnprocessedPins(): ', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/pin-local-file Upload and pin a file to the local IPFS node.
   * @apiPermission public
   * @apiName PinLocalFile
   * @apiGroup REST IPFS
   *
   * @apiDescription Upload and pin a file via HTTP multipart form data and add it to the localIPFS node. The file will be stored in the IPFS network and a CID (Content Identifier) will be returned.
   *
   * @apiParam {File} file File to upload (required, multipart form data)
   *
   * @apiExample Example usage:
   * curl -X POST -F "file=@/path/to/your/file.txt" localhost:5001/ipfs/pin-local-file
   *
   * @apiSuccess {String} cid Content Identifier (CID) of the uploaded file
   *
   * @apiSuccessExample {json} Success-Response:
   *     HTTP/1.1 200 OK
   *     {
   *       "cid": "bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq",
   *       "success": true
   *     }
   *
   * @apiError UnprocessableEntity Missing or invalid file parameter
   * @apiError InternalServerError Error uploading file to IPFS
   *
   * @apiErrorExample {json} Error-Response:
   *     HTTP/1.1 422 Unprocessable Entity
   *     {
   *       "status": 422,
   *       "error": "Unprocessable Entity"
   *     }
   */
  // Upload a file via HTTP and add it to the IPFS node.
  async pinLocalFile (ctx) {
    try {
      // console.log('ctx.request.files: ', ctx.request.files)

      const file = ctx.request.files.file
      // console.log('file: ', file)

      const result = await this.useCases.ipfs.pinLocalFile({ file })

      ctx.body = result
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/pinLocalFile(): ', err)
      this.handleError(ctx, err)
    }
  }

  // DRY error handler
  handleError (ctx, err) {
    // If an HTTP status is specified by the buisiness logic, use that.
    if (err.status) {
      if (err.message) {
        ctx.throw(err.status, err.message)
      } else {
        ctx.throw(err.status)
      }
    } else {
      // By default use a 422 error if the HTTP status is not specified.
      ctx.throw(422, err.message)
    }
  }
}

// module.exports = IpfsRESTControllerLib
export default IpfsRESTControllerLib
