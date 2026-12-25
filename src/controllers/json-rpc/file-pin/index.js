/*
  This is the JSON RPC router for the file-pin API
*/

// Public npm libraries
import jsonrpc from 'jsonrpc-lite'

// Local libraries
// import config from '../../../../config/index.js'

class FilePinRPC {
  constructor (localConfig = {}) {
    // Dependency Injection.
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of Adapters library required when instantiating File Pin JSON RPC Controller.'
      )
    }
    this.useCases = localConfig.useCases
    if (!this.useCases) {
      throw new Error(
        'Instance of Use Cases library required when instantiating File Pin JSON RPC Controller.'
      )
    }

    // Encapsulate dependencies
    this.jsonrpc = jsonrpc

    // Bind 'this' object to all subfunctions
    this.filePinRouter = this.filePinRouter.bind(this)
    this.getFileMetadata = this.getFileMetadata.bind(this)
    this.getPins = this.getPins.bind(this)
    this.pinClaim = this.pinClaim.bind(this)
    this.getPaymentAddress = this.getPaymentAddress.bind(this)
    this.getPinStatus = this.getPinStatus.bind(this)
    this.getPinByPayment = this.getPinByPayment.bind(this)
    this.getPinByClaim = this.getPinByClaim.bind(this)
    this.hasBlock = this.hasBlock.bind(this)
  }

  // This is the top-level router for this library.
  // This is a bit different than other router libraries, because there is
  // only one response, which is a string about this node.
  async filePinRouter (rpcData) {
    console.log('debugging: filePinRouter from ipfs-file-pin-service triggered')

    let endpoint = 'unknown'
    try {
      // console.log('userRouter rpcData: ', rpcData)

      endpoint = rpcData.payload.params.endpoint
      // let user

      // Route the call based on the value of the method property.
      switch (endpoint) {
        case 'getFileMetadata':
          // await this.rateLimit.limiter(rpcData.from)
          return await this.getFileMetadata(rpcData)
        case 'getPins':
          return await this.getPins(rpcData)
        case 'pinClaim':
          return await this.pinClaim(rpcData)
        case 'getPaymentAddress':
          return await this.getPaymentAddress(rpcData)
        case 'getPinStatus':
          return await this.getPinStatus(rpcData)
        case 'getPinByPayment':
          return await this.getPinByPayment(rpcData)
        case 'getPinByClaim':
          return await this.getPinByClaim(rpcData)
        case 'hasBlock':
          return await this.hasBlock(rpcData)
      }
    } catch (err) {
      console.error('Error in FilePinRPC/rpcRouter(): ', err)
      // throw err

      return {
        success: false,
        status: err.status || 500,
        message: err.message,
        endpoint
      }
    }
  }

  /**
   * @api {JSON} /getPins List latest pinned content
   * @apiPermission public
   * @apiName GetFileMetadata
   * @apiGroup JSON File Pin
   *
   * @apiExample Example usage:
   * {"jsonrpc":"2.0","id":"123","method":"file-pin","params":{ "endpoint": "getPins" }}
   *
   * @apiParam {string} endpoint      (required)
   *
   */
  // Get metadata of a file, given a CID.
  async getPins (rpcData) {
    try {
      const { page } = rpcData.payload.params

      const pins = await this.useCases.ipfs.getPinClaims({ page })

      return {
        pins,
        endpoint: 'getPins',
        success: true,
        status: 200,
        message: 'pins property is an array of latest 20 pinned items'
      }
    } catch (err) {
      console.error('Error in getPins(): ', err)
      // throw err

      // Return an error response
      return {
        success: false,
        status: 422,
        message: err.message,
        endpoint: 'getPins'
      }
    }
  }

  /**
   * @api {JSON} /file-pin Get File Metadata
   * @apiPermission public
   * @apiName GetFileMetadata
   * @apiGroup JSON File Pin
   *
   * @apiExample Example usage:
   * {"jsonrpc":"2.0","id":"123","method":"file-pin","params":{ "endpoint": "getFileMetadata", "cid": "bafkreigpum2rybhf6c242fo6r6s4wezdo7i2r4fq6mm3yrmahaa3dwp6p4"}}
   *
   * @apiParam {String} cid       (required)
   * @apiParam {string} endpoint      (required)
   *
   */
  // Get metadata of a file, given a CID.
  async getFileMetadata (rpcData) {
    try {
      // console.log('getUser rpcData: ', rpcData)

      // Throw error if rpcData does not include 'userId' property for target user.
      const cid = rpcData.payload.params.cid

      const Pins = this.adapters.localdb.Pins

      let fileMetadata = {}

      const pinModel = await Pins.find({ cid })
      if (pinModel.length > 0) {
        fileMetadata = pinModel[0]
        fileMetadata.pobTxDetails = {}
        fileMetadata.claimTxDetails = {}
      }
      console.log('fileMetadata: ', fileMetadata)

      return {
        fileMetadata,
        endpoint: 'getFileMetadata',
        success: true,
        status: 200,
        message: 'pin status, filename, and other metadata for a given CID'
      }
    } catch (err) {
      console.error('Error in getFileMetadata(): ', err)
      // throw err

      // Return an error response
      return {
        success: false,
        status: 422,
        message: err.message,
        endpoint: 'getFileMetadata'
      }
    }
  }

  /**
 * @api {JSON} /pinClaim Claim a file to be pinned
 * @apiPermission public
 * @apiName PinClaim
 * @apiGroup JSON File Pin
 *
 * @apiExample Example usage:
 * {"jsonrpc":"2.0","id":"123","method":"file-pin","params":{ "endpoint": "pinClaim" , "proofOfBurnTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c", "cid": "bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq", "claimTxid": "c71e2f2cdf8658d90c61ac6183b8ffeeb359779807b317386044705d8352f0f2", "filename": "mutable-67ccefcca67097473e78ca10.json", "address": "bitcoincash:qqs2wrahl6azn9qdyrmp9ygeejqvzr8ruv7e9m30fr" }}
 *
 * @apiParam {string} endpoint      (required)
 * @apiParam {string} proofOfBurnTxid Payment txid (field name retained; PS010 §5.2).
 *
 */
  // Process pin claim
  async pinClaim (rpcData) {
    try {
      const result = await this.useCases.ipfs.processPinClaim(rpcData.payload.params)

      // Report the real verdict. processPinClaim() soft-rejects (F2/F4/F6/F7,
      // claim-binding failures, ...) with `{ success: false, details }`; those
      // must not be returned to JSON-RPC clients as successes.
      const success = result.success !== false

      return {
        endpoint: 'pinClaim',
        success,
        status: success ? 200 : 422,
        message: result.details,
        details: result.details
      }
    } catch (err) {
      console.error('Error in pinClaim(): ', err)
      // Return an error response
      return {
        success: false,
        status: 422,
        message: err.message,
        endpoint: 'pinClaim'
      }
    }
  }

  /**
   * @api {JSON} /getPaymentAddress Get the BCH pin quote
   * @apiPermission public
   * @apiName GetPaymentAddress
   * @apiGroup JSON File Pin
   *
   * @apiExample Example usage:
   * {"jsonrpc":"2.0","id":"123","method":"file-pin","params":{ "endpoint": "getPaymentAddress" }}
   *
   * @apiParam {string} endpoint      (required)
   *
   */
  // Return the BCH address and sats-per-MB rate a client must pay for a pin.
  // The quote fields are returned at the top level, so a consumer can relay the
  // document untouched. With the pool registry enabled, validFromHeight and
  // registryTxid are included as well.
  async getPaymentAddress (rpcData) {
    try {
      const paymentAddress = await this.useCases.ipfs.getPaymentAddress()

      return {
        ...paymentAddress,
        endpoint: 'getPaymentAddress',
        success: true,
        status: 200,
        message: 'BCH payment address, sats-per-MB rate, and flat minimum payment (PS010 floor) to pay for a pin'
      }
    } catch (err) {
      console.error('Error in getPaymentAddress(): ', err)
      // throw err

      // Return an error response. Preserve meaningful statuses (e.g. 503 when
      // payments are disabled) so a relaying consumer can pass them through.
      return {
        success: false,
        status: err.status || 422,
        message: err.message,
        endpoint: 'getPaymentAddress'
      }
    }
  }

  /**
   * @api {JSON} /getPinStatus Get the pin status of a CID
   * @apiPermission public
   * @apiName GetPinStatus
   * @apiGroup JSON File Pin
   *
   * @apiExample Example usage:
   * {"jsonrpc":"2.0","id":"123","method":"file-pin","params":{ "endpoint": "getPinStatus", "cid": "bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq" }}
   *
   * @apiParam {String} cid       (required)
   * @apiParam {string} endpoint      (required)
   *
   */
  // Return the pin record for a CID. The record fields are returned at the top
  // level, so a consumer can relay the document untouched.
  async getPinStatus (rpcData) {
    try {
      const { cid } = rpcData.payload.params

      const pinStatus = await this.useCases.ipfs.getPinStatus({ cid })

      // Convert a Mongoose document to a plain object before spreading.
      // ({...doc} on a Mongoose doc is empty; toObject() exposes the fields.)
      const pinPlain = pinStatus && typeof pinStatus.toObject === 'function'
        ? pinStatus.toObject()
        : pinStatus

      return {
        ...pinPlain,
        endpoint: 'getPinStatus',
        success: true,
        status: 200,
        message: 'pin status and other metadata for a given CID'
      }
    } catch (err) {
      console.error('Error in getPinStatus(): ', err)
      // throw err

      // Return an error response
      return {
        success: false,
        status: 422,
        message: err.message,
        endpoint: 'getPinStatus'
      }
    }
  }

  /**
   * @api {JSON} /getPinByPayment Get the pin claim backed by a payment txid
   * @apiPermission public
   * @apiName GetPinByPayment
   * @apiGroup JSON File Pin
   *
   * @apiExample Example usage:
   * {"jsonrpc":"2.0","id":"123","method":"file-pin","params":{ "endpoint": "getPinByPayment", "txid": "52dd6c80fbdc93c79b2421fe3cb5e610f9ab41da629acc5fdf2943776445f6a9" }}
   *
   * @apiParam {String} txid       (required)
   * @apiParam {string} endpoint      (required)
   *
   */
  // Return the pin record backed by a BCH payment txid. The record fields are
  // returned at the top level, so a consumer can relay the document untouched.
  async getPinByPayment (rpcData) {
    try {
      const { txid } = rpcData.payload.params

      const pin = await this.useCases.ipfs.getPinByPayment({ txid })

      // Convert a Mongoose document to a plain object before spreading.
      // ({...doc} on a Mongoose doc is empty; toObject() exposes the fields.)
      const pinPlain = pin && typeof pin.toObject === 'function'
        ? pin.toObject()
        : pin

      return {
        ...pinPlain,
        endpoint: 'getPinByPayment',
        success: true,
        status: 200,
        message: 'pin claim backed by this payment txid'
      }
    } catch (err) {
      console.error('Error in getPinByPayment(): ', err)

      // Preserve meaningful statuses (404 for an unknown payment, 422 for a
      // malformed txid) so a relaying consumer can pass them through.
      return {
        success: false,
        status: err.status || 422,
        message: err.message,
        endpoint: 'getPinByPayment'
      }
    }
  }

  /**
   * @api {JSON} /getPinByClaim Get the pin claim with a given claim txid
   * @apiPermission public
   * @apiName GetPinByClaim
   * @apiGroup JSON File Pin
   *
   * @apiExample Example usage:
   * {"jsonrpc":"2.0","id":"123","method":"file-pin","params":{ "endpoint": "getPinByClaim", "txid": "f7883287aac6eb6e4158b5ccd5032b1c3a94eff2a877d4a7ba1429f595f94bad" }}
   *
   * @apiParam {String} txid       (required)
   * @apiParam {string} endpoint      (required)
   *
   */
  // Return the pin record whose claim txid matches. A PS010 claim names its
  // payment in its OP_RETURN and does not spend it, so the consumer cannot
  // resolve a claim txid through vin[0]; this exact-match lookup is the
  // authoritative path. The record fields are returned at the top level, so a
  // consumer can relay the document untouched.
  async getPinByClaim (rpcData) {
    try {
      const { txid } = rpcData.payload.params

      const pin = await this.useCases.ipfs.getPinByClaim({ txid })

      // Convert a Mongoose document to a plain object before spreading.
      // ({...doc} on a Mongoose doc is empty; toObject() exposes the fields.)
      const pinPlain = pin && typeof pin.toObject === 'function'
        ? pin.toObject()
        : pin

      return {
        ...pinPlain,
        endpoint: 'getPinByClaim',
        success: true,
        status: 200,
        message: 'pin claim with this claim txid'
      }
    } catch (err) {
      console.error('Error in getPinByClaim(): ', err)

      // Preserve meaningful statuses (404 for an unknown claim, 422 for a
      // malformed txid) so a relaying consumer can pass them through.
      return {
        success: false,
        status: err.status || 422,
        message: err.message,
        endpoint: 'getPinByClaim'
      }
    }
  }

  /**
   * @api {JSON} /hasBlock Possession proof for a CID
   * @apiPermission public
   * @apiName HasBlock
   * @apiGroup JSON File Pin
   *
   * @apiExample Example usage:
   * {"jsonrpc":"2.0","id":"123","method":"file-pin","params":{ "endpoint": "hasBlock", "cid": "bafkreigdjrcalphehng2fu7wa3ko3z6hzxn3guij3pficgwjjmi74sci44", "nonce": "9f2c4a1e5b7d" }}
   *
   * @apiParam {String} cid       (required)
   * @apiParam {String} nonce     (required) Fresh caller-chosen challenge, max 256 characters.
   * @apiParam {string} endpoint      (required)
   *
   */
  // T3 possession proof (docs/requirements-pin-integrity-scoring.md §3): the
  // node returns sha256(nonce || its stored block bytes) for a CID it holds
  // locally. The raw bytes are never returned. A CID this node does not store
  // is an honest negative ({ success: true, has: false }), not an error.
  async hasBlock (rpcData) {
    try {
      const { cid, nonce } = rpcData.payload.params

      // Reject an obviously malformed challenge at the RPC boundary, before it
      // reaches the helia layer. The use case repeats these checks so it stays
      // safe to call directly.
      if (typeof cid !== 'string' || !cid.trim()) {
        const err = new Error('cid is required.')
        err.status = 422
        throw err
      }

      if (typeof nonce !== 'string' || !nonce) {
        const err = new Error('nonce is required.')
        err.status = 422
        throw err
      }

      const result = await this.useCases.ipfs.hasBlock({ cid, nonce })

      return {
        ...result,
        endpoint: 'hasBlock',
        success: true,
        status: 200
      }
    } catch (err) {
      console.error('Error in hasBlock(): ', err)

      return {
        success: false,
        status: err.status || 422,
        message: err.message,
        endpoint: 'hasBlock'
      }
    }
  }
}

export default FilePinRPC
