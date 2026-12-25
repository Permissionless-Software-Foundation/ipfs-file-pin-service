/*
Unit tests for the json-rpc/about/index.js file.
*/

// Public npm libraries
import sinon from 'sinon'

import { assert } from 'chai'

// Local libraries
import FilePinRPC from '../../../../src/controllers/json-rpc/file-pin/index.js'

import adapters from '../../mocks/adapters/index.js'
import UseCasesMock from '../../mocks/use-cases/index.js'

describe('#FilePinRPC', () => {
  let uut
  let sandbox

  beforeEach(() => {
    sandbox = sinon.createSandbox()

    const useCases = new UseCasesMock()
    uut = new FilePinRPC({ adapters, useCases })
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('should throw an error if adapters are not passed in', () => {
      try {
        uut = new FilePinRPC()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Adapters library required when instantiating File Pin JSON RPC Controller.'
        )
      }
    })

    it('should throw an error if useCases are not passed in', () => {
      try {
        uut = new FilePinRPC({ adapters })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Use Cases library required when instantiating File Pin JSON RPC Controller.'
        )
      }
    })
  })

  describe('#filePinRouter', () => {
    it('should route the call to the getFileMetadata endpoint', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getFileMetadata'
          }
        }
      }
      sandbox.stub(uut, 'getFileMetadata').resolves(true)
      const result = await uut.filePinRouter(rpcData)
      assert.isTrue(result)
    })
    it('should route the call to the getPins endpoint', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPins'
          }
        }
      }
      sandbox.stub(uut, 'getPins').resolves(true)
      const result = await uut.filePinRouter(rpcData)
      assert.isTrue(result)
    })
    it('should route the call to the getPins endpoint', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'pinClaim'
          }
        }
      }
      sandbox.stub(uut, 'pinClaim').resolves(true)
      const result = await uut.filePinRouter(rpcData)
      assert.isTrue(result)
    })
    it('should route the call to the getPaymentAddress endpoint', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPaymentAddress'
          }
        }
      }
      sandbox.stub(uut, 'getPaymentAddress').resolves(true)
      const result = await uut.filePinRouter(rpcData)
      assert.isTrue(result)
    })
    it('should route the call to the getPinStatus endpoint', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinStatus',
            cid: 'bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq'
          }
        }
      }
      sandbox.stub(uut, 'getPinStatus').resolves(true)
      const result = await uut.filePinRouter(rpcData)
      assert.isTrue(result)
    })
    it('should route the call to the getPinByPayment endpoint', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinByPayment',
            txid: '52dd6c80fbdc93c79b2421fe3cb5e610f9ab41da629acc5fdf2943776445f6a9'
          }
        }
      }
      sandbox.stub(uut, 'getPinByPayment').resolves(true)
      const result = await uut.filePinRouter(rpcData)
      assert.isTrue(result)
    })
    it('should route the call to the getPinByClaim endpoint', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinByClaim',
            txid: 'f7883287aac6eb6e4158b5ccd5032b1c3a94eff2a877d4a7ba1429f595f94bad'
          }
        }
      }
      sandbox.stub(uut, 'getPinByClaim').resolves(true)
      const result = await uut.filePinRouter(rpcData)
      assert.isTrue(result)
    })
    it('should route the call to the hasBlock endpoint', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'hasBlock',
            cid: 'bafkreigdjrcalphehng2fu7wa3ko3z6hzxn3guij3pficgwjjmi74sci44',
            nonce: '9f2c4a1e5b7d'
          }
        }
      }
      sandbox.stub(uut, 'hasBlock').resolves(true)
      const result = await uut.filePinRouter(rpcData)
      assert.isTrue(result)
    })
    it('should handle error', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'pinClaim'
          }
        }
      }
      sandbox.stub(uut, 'pinClaim').throws(new Error('pin claim error'))
      const result = await uut.filePinRouter(rpcData)
      assert.isFalse(result.success)
      assert.equal(result.status, 500)
      assert.equal(result.message, 'pin claim error')
      assert.equal(result.endpoint, 'pinClaim')
    })
  })

  describe('#getPins', () => {
    it('should get pins', async () => {
      const rpcData = {
        payload: {
          params: {
            page: 1
          }
        }
      }
      sandbox.stub(uut.useCases.ipfs, 'getPinClaims').resolves([])
      const result = await uut.getPins(rpcData)

      assert.equal(result.success, true)
      assert.equal(result.status, 200)
      assert.equal(result.message, 'pins property is an array of latest 20 pinned items')
      assert.equal(result.endpoint, 'getPins')
    })

    it('should handle error', async () => {
      const rpcData = {
        payload: {
          params: {
            page: 1
          }
        }
      }

      sandbox.stub(uut.useCases.ipfs, 'getPinClaims').throws(new Error('getPins error'))
      const result = await uut.getPins(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, 'getPins error')
      assert.equal(result.endpoint, 'getPins')
    })
  })

  describe('#getPins', () => {
    it('should get pins', async () => {
      const rpcData = {
        payload: {
          params: {
            page: 1
          }
        }
      }

      sandbox.stub(uut.useCases.ipfs, 'getPinClaims').resolves([])
      const result = await uut.getPins(rpcData)

      assert.equal(result.success, true)
      assert.equal(result.status, 200)
      assert.equal(result.message, 'pins property is an array of latest 20 pinned items')
      assert.equal(result.endpoint, 'getPins')
    })

    it('should handle error', async () => {
      const rpcData = {
        payload: {
          params: {
            page: 1
          }
        }
      }

      sandbox.stub(uut.useCases.ipfs, 'getPinClaims').throws(new Error('getPins error'))
      const result = await uut.getPins(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, 'getPins error')
      assert.equal(result.endpoint, 'getPins')
    })
  })

  describe('#getFileMetadata', () => {
    it('should get file metadatas', async () => {
      const rpcData = {
        payload: {
          params: {
            cid: 'bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq'
          }
        }
      }
      sandbox.stub(uut.adapters.localdb.Pins, 'find').resolves([{ _id: 'pin id' }])
      const result = await uut.getFileMetadata(rpcData)

      assert.equal(result.success, true)
      assert.equal(result.status, 200)
      assert.equal(result.message, 'pin status, filename, and other metadata for a given CID')
      assert.equal(result.endpoint, 'getFileMetadata')
      assert.property(result, 'fileMetadata')
      assert.isObject(result.fileMetadata)
      assert.property(result.fileMetadata, 'pobTxDetails')
      assert.property(result.fileMetadata, 'claimTxDetails')
    })
    it('should handle emtpy array of pins', async () => {
      const rpcData = {
        payload: {
          params: {
            cid: 'bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq'
          }
        }
      }
      sandbox.stub(uut.adapters.localdb.Pins, 'find').resolves([])
      const result = await uut.getFileMetadata(rpcData)

      assert.equal(result.success, true)
      assert.equal(result.status, 200)
      assert.equal(result.message, 'pin status, filename, and other metadata for a given CID')
      assert.equal(result.endpoint, 'getFileMetadata')
      assert.property(result, 'fileMetadata')
      assert.isObject(result.fileMetadata)
    })
    it('should handle error', async () => {
      const rpcData = {
        payload: {
          params: {
            cid: 'bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq'
          }
        }
      }
      sandbox.stub(uut.adapters.localdb.Pins, 'find').throws(new Error('getFileMetadata error'))
      const result = await uut.getFileMetadata(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, 'getFileMetadata error')
      assert.equal(result.endpoint, 'getFileMetadata')
    })
  })
  describe('#pinClaim', () => {
    it('should  process pin claim', async () => {
      const rpcData = {
        payload: {
          params: {
            proofOfBurnTxid: 'proofOfBurnTxid',
            cid: 'cid',
            claimTxid: 'claimTxid',
            filename: 'filename',
            address: 'address'
          }
        }
      }
      sandbox.stub(uut.useCases.ipfs, 'processPinClaim').resolves({ details: 'pin claim success' })
      const result = await uut.pinClaim(rpcData)

      assert.equal(result.success, true)
      assert.equal(result.status, 200)
      assert.equal(result.message, 'pin claim success')
      assert.equal(result.details, 'pin claim success')
      assert.equal(result.endpoint, 'pinClaim')
    })

    it('should report a soft rejection as success:false with status 422 (P-1)', async () => {
      const rpcData = {
        payload: {
          params: {
            proofOfBurnTxid: 'proofOfBurnTxid',
            cid: 'cid',
            claimTxid: 'claimTxid',
            filename: 'filename',
            address: 'address'
          }
        }
      }
      const details = 'F2/F6: Payment TX has no output paying the configured payout address.'
      sandbox.stub(uut.useCases.ipfs, 'processPinClaim').resolves({ success: false, details })

      const result = await uut.pinClaim(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, details)
      assert.equal(result.details, details)
      assert.equal(result.endpoint, 'pinClaim')
    })

    it('should report success:false and status 422 when success is explicitly false (P-1)', async () => {
      const rpcData = { payload: { params: {} } }
      sandbox.stub(uut.useCases.ipfs, 'processPinClaim').resolves({ success: false, details: 'F7: not configured' })

      const result = await uut.pinClaim(rpcData)

      assert.isFalse(result.success)
      assert.equal(result.status, 422)
    })

    it('should handle error', async () => {
      const rpcData = {
        payload: {
          params: {
            proofOfBurnTxid: 'proofOfBurnTxid',
            cid: 'cid',
            claimTxid: 'claimTxid',
            filename: 'filename',
            address: 'address'
          }
        }
      }
      sandbox.stub(uut.useCases.ipfs, 'processPinClaim').throws(new Error('pin claim error'))
      const result = await uut.pinClaim(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, 'pin claim error')
      assert.equal(result.endpoint, 'pinClaim')
    })
  })

  describe('#getPaymentAddress', () => {
    it('should return the pin quote', async () => {
      const rpcData = { payload: { params: { endpoint: 'getPaymentAddress' } } }
      const quote = {
        address: 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr',
        satsPerMb: 2000,
        minPaymentSats: 4000,
        pricingFormula: 'required = max(ceil(fileSizeBytes / 1000000 * satsPerMb), minPaymentSats)'
      }
      sandbox.stub(uut.useCases.ipfs, 'getPaymentAddress').resolves(quote)

      const result = await uut.getPaymentAddress(rpcData)

      assert.equal(result.success, true)
      assert.equal(result.status, 200)
      assert.equal(result.endpoint, 'getPaymentAddress')
      assert.equal(result.message, 'BCH payment address, sats-per-MB rate, and flat minimum payment (PS010 floor) to pay for a pin')
      // The quote fields must be at the top level, so a consumer can relay the
      // document untouched.
      assert.equal(result.address, quote.address)
      assert.equal(result.satsPerMb, quote.satsPerMb)
      assert.equal(result.minPaymentSats, quote.minPaymentSats)
      assert.equal(result.pricingFormula, quote.pricingFormula)
    })

    it('should return the registry epoch fields when the pool registry is enabled', async () => {
      const rpcData = { payload: { params: { endpoint: 'getPaymentAddress' } } }
      const quote = {
        address: 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr',
        satsPerMb: 2000,
        validFromHeight: 812345,
        registryTxid: 'registry txid'
      }
      sandbox.stub(uut.useCases.ipfs, 'getPaymentAddress').resolves(quote)

      const result = await uut.getPaymentAddress(rpcData)

      assert.equal(result.address, quote.address)
      assert.equal(result.satsPerMb, quote.satsPerMb)
      assert.equal(result.validFromHeight, quote.validFromHeight)
      assert.equal(result.registryTxid, quote.registryTxid)
    })

    it('should handle error', async () => {
      const rpcData = { payload: { params: { endpoint: 'getPaymentAddress' } } }
      sandbox.stub(uut.useCases.ipfs, 'getPaymentAddress').throws(new Error('getPaymentAddress error'))

      const result = await uut.getPaymentAddress(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, 'getPaymentAddress error')
      assert.equal(result.endpoint, 'getPaymentAddress')
    })

    it('should preserve a meaningful error status', async () => {
      const rpcData = { payload: { params: { endpoint: 'getPaymentAddress' } } }
      const err = new Error('BCH payments are disabled (ACCEPT_BCH_PAYMENT=false).')
      err.status = 503
      sandbox.stub(uut.useCases.ipfs, 'getPaymentAddress').throws(err)

      const result = await uut.getPaymentAddress(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 503)
      assert.equal(result.endpoint, 'getPaymentAddress')
    })
  })

  describe('#getPinStatus', () => {
    it('should return the pin status record', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinStatus',
            cid: 'bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq'
          }
        }
      }
      const pinStatus = {
        proofOfBurnTxid: 'proofOfBurnTxid',
        cid: rpcData.payload.params.cid,
        filename: 'filename',
        claimTxid: 'claimTxid',
        validClaim: true,
        dataPinned: true,
        fileSize: 100,
        payoutAddress: 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr',
        satsPaid: 2000
      }
      const getPinStatusStub = sandbox
        .stub(uut.useCases.ipfs, 'getPinStatus')
        .resolves(pinStatus)

      const result = await uut.getPinStatus(rpcData)

      assert.equal(result.success, true)
      assert.equal(result.status, 200)
      assert.equal(result.endpoint, 'getPinStatus')
      assert.equal(result.message, 'pin status and other metadata for a given CID')
      // The record fields must be at the top level, so a consumer can relay the
      // document untouched.
      assert.equal(result.cid, pinStatus.cid)
      assert.equal(result.proofOfBurnTxid, pinStatus.proofOfBurnTxid)
      assert.equal(result.validClaim, true)
      assert.equal(result.dataPinned, true)
      assert.equal(result.satsPaid, pinStatus.satsPaid)
      assert.isTrue(getPinStatusStub.calledOnceWith({ cid: pinStatus.cid }))
    })

    it('should unwrap a Mongoose document with toObject() before spreading (M-1)', async () => {
      const cid = 'bafkreixxyz'
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinStatus',
            cid
          }
        }
      }
      const proofOfBurnTxid =
        'be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c'
      const record = {
        cid,
        proofOfBurnTxid,
        filename: 'a.txt'
      }
      // A Mongoose document exposes its fields via toObject(); spreading the
      // document directly yields an empty object, because the field data is
      // not own-enumerable.
      const mongooseLikeDoc = {
        _doc: record,
        toObject () {
          return record
        }
      }
      sandbox
        .stub(uut.useCases.ipfs, 'getPinStatus')
        .resolves(mongooseLikeDoc)

      const result = await uut.getPinStatus(rpcData)

      // Mirror the JSON-RPC wire format.
      const wire = JSON.parse(JSON.stringify(result))

      assert.equal(wire.cid, cid)
      assert.equal(wire.proofOfBurnTxid, proofOfBurnTxid)
      assert.equal(wire.filename, 'a.txt')
      assert.equal(wire.success, true)
      assert.equal(wire.status, 200)
      assert.equal(wire.endpoint, 'getPinStatus')
    })

    it('should return no cid when the use case returns null', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinStatus',
            cid: 'bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq'
          }
        }
      }
      sandbox.stub(uut.useCases.ipfs, 'getPinStatus').resolves(null)

      const result = await uut.getPinStatus(rpcData)

      assert.deepEqual(result, {
        success: true,
        status: 200,
        endpoint: 'getPinStatus',
        message: 'pin status and other metadata for a given CID'
      })
      assert.notProperty(result, 'cid')
    })

    it('should return no cid when the CID has no pin record', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinStatus',
            cid: 'bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq'
          }
        }
      }
      sandbox.stub(uut.useCases.ipfs, 'getPinStatus').resolves(undefined)

      const result = await uut.getPinStatus(rpcData)

      assert.equal(result.success, true)
      assert.equal(result.status, 200)
      assert.equal(result.endpoint, 'getPinStatus')
      assert.notProperty(result, 'cid')
    })

    it('should handle error', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinStatus',
            cid: 'bafybeied3zdwdiro7fqytyha2yfband4lwcrtozmf6shynylt3kexh26dq'
          }
        }
      }
      sandbox.stub(uut.useCases.ipfs, 'getPinStatus').throws(new Error('getPinStatus error'))

      const result = await uut.getPinStatus(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, 'getPinStatus error')
      assert.equal(result.endpoint, 'getPinStatus')
    })
  })

  describe('#getPinByPayment', () => {
    const TXID =
      '52dd6c80fbdc93c79b2421fe3cb5e610f9ab41da629acc5fdf2943776445f6a9'

    it('should return the pin document with the RPC envelope', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinByPayment',
            txid: TXID
          }
        }
      }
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
      const getPinByPaymentStub = sandbox
        .stub(uut.useCases.ipfs, 'getPinByPayment')
        .resolves(pin)

      const result = await uut.getPinByPayment(rpcData)

      assert.equal(result.success, true)
      assert.equal(result.status, 200)
      assert.equal(result.endpoint, 'getPinByPayment')
      assert.equal(result.message, 'pin claim backed by this payment txid')
      // The record fields must be at the top level, so a consumer can relay
      // the document untouched.
      assert.equal(result.paymentTxid, TXID)
      assert.equal(result.pinStatus, 'pinned')
      assert.equal(result.cid, pin.cid)
      assert.isTrue(getPinByPaymentStub.calledOnceWith({ txid: TXID }))
    })

    it('should unwrap a Mongoose document with toObject() before spreading', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinByPayment',
            txid: TXID
          }
        }
      }
      const record = {
        paymentTxid: TXID,
        cid: 'bafkreixxyz',
        pinStatus: 'awaiting-pin'
      }
      // A Mongoose document exposes its fields via toObject(); spreading the
      // document directly yields an empty object.
      const mongooseLikeDoc = {
        _doc: record,
        toObject () {
          return record
        }
      }
      sandbox
        .stub(uut.useCases.ipfs, 'getPinByPayment')
        .resolves(mongooseLikeDoc)

      const result = await uut.getPinByPayment(rpcData)

      // Mirror the JSON-RPC wire format.
      const wire = JSON.parse(JSON.stringify(result))

      assert.equal(wire.cid, record.cid)
      assert.equal(wire.paymentTxid, TXID)
      assert.equal(wire.pinStatus, 'awaiting-pin')
      assert.equal(wire.success, true)
      assert.equal(wire.status, 200)
      assert.equal(wire.endpoint, 'getPinByPayment')
    })

    it('should propagate a 404 for an unknown payment txid', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinByPayment',
            txid: TXID
          }
        }
      }
      const err = new Error(`No pin claim is backed by payment txid ${TXID}.`)
      err.status = 404
      sandbox.stub(uut.useCases.ipfs, 'getPinByPayment').rejects(err)

      const result = await uut.getPinByPayment(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 404)
      assert.equal(result.message, err.message)
      assert.equal(result.endpoint, 'getPinByPayment')
    })

    it('should default to 422 when the error carries no status', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinByPayment',
            txid: 'abc'
          }
        }
      }
      sandbox.stub(uut.useCases.ipfs, 'getPinByPayment').throws(new Error('bad txid'))

      const result = await uut.getPinByPayment(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, 'bad txid')
      assert.equal(result.endpoint, 'getPinByPayment')
    })
  })

  describe('#getPinByClaim', () => {
    const CLAIM_TXID =
      'f7883287aac6eb6e4158b5ccd5032b1c3a94eff2a877d4a7ba1429f595f94bad'

    it('should return the pin document with the RPC envelope', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinByClaim',
            txid: CLAIM_TXID
          }
        }
      }
      const pin = {
        schemaVersion: 1,
        success: true,
        paymentTxid: '52dd6c80fbdc93c79b2421fe3cb5e610f9ab41da629acc5fdf2943776445f6a9',
        claimTxid: CLAIM_TXID,
        cid: 'bafkreigdjrcalphehng2fu7wa3ko3z6hzxn3guij3pficgwjjmi74sci44',
        pinStatus: 'pinned',
        pinned: true,
        paid: 546
      }
      const getPinByClaimStub = sandbox
        .stub(uut.useCases.ipfs, 'getPinByClaim')
        .resolves(pin)

      const result = await uut.getPinByClaim(rpcData)

      assert.equal(result.success, true)
      assert.equal(result.status, 200)
      assert.equal(result.endpoint, 'getPinByClaim')
      assert.equal(result.message, 'pin claim with this claim txid')
      assert.equal(result.claimTxid, CLAIM_TXID)
      assert.equal(result.pinStatus, 'pinned')
      assert.equal(result.cid, pin.cid)
      assert.isTrue(getPinByClaimStub.calledOnceWith({ txid: CLAIM_TXID }))
    })

    it('should unwrap a Mongoose document with toObject() before spreading', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinByClaim',
            txid: CLAIM_TXID
          }
        }
      }
      const record = {
        paymentTxid: '52dd6c80fbdc93c79b2421fe3cb5e610f9ab41da629acc5fdf2943776445f6a9',
        claimTxid: CLAIM_TXID,
        cid: 'bafkreixxyz',
        pinStatus: 'awaiting-pin'
      }
      const mongooseLikeDoc = {
        _doc: record,
        toObject () {
          return record
        }
      }
      sandbox
        .stub(uut.useCases.ipfs, 'getPinByClaim')
        .resolves(mongooseLikeDoc)

      const result = await uut.getPinByClaim(rpcData)

      const wire = JSON.parse(JSON.stringify(result))

      assert.equal(wire.claimTxid, CLAIM_TXID)
      assert.equal(wire.cid, record.cid)
      assert.equal(wire.pinStatus, 'awaiting-pin')
      assert.equal(wire.success, true)
      assert.equal(wire.status, 200)
      assert.equal(wire.endpoint, 'getPinByClaim')
    })

    it('should propagate a 404 for an unknown claim txid', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinByClaim',
            txid: CLAIM_TXID
          }
        }
      }
      const err = new Error(`No pin claim has claim txid ${CLAIM_TXID}.`)
      err.status = 404
      sandbox.stub(uut.useCases.ipfs, 'getPinByClaim').rejects(err)

      const result = await uut.getPinByClaim(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 404)
      assert.equal(result.message, err.message)
      assert.equal(result.endpoint, 'getPinByClaim')
    })

    it('should default to 422 when the error carries no status', async () => {
      const rpcData = {
        payload: {
          params: {
            endpoint: 'getPinByClaim',
            txid: 'abc'
          }
        }
      }
      sandbox.stub(uut.useCases.ipfs, 'getPinByClaim').throws(new Error('bad txid'))

      const result = await uut.getPinByClaim(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, 'bad txid')
      assert.equal(result.endpoint, 'getPinByClaim')
    })
  })

  describe('#hasBlock', () => {
    const CID = 'bafkreigdjrcalphehng2fu7wa3ko3z6hzxn3guij3pficgwjjmi74sci44'
    const NONCE = '9f2c4a1e5b7d'

    it('should return the possession proof envelope', async () => {
      const rpcData = {
        payload: {
          params: { endpoint: 'hasBlock', cid: CID, nonce: NONCE }
        }
      }
      const proof = 'a'.repeat(64)
      const hasBlockStub = sandbox
        .stub(uut.useCases.ipfs, 'hasBlock')
        .resolves({ has: true, blockCount: 2, proof })

      const result = await uut.hasBlock(rpcData)

      // The response shape is exactly what the scorer consumes: no message, no
      // block bytes.
      assert.deepEqual(result, {
        has: true,
        blockCount: 2,
        proof,
        endpoint: 'hasBlock',
        success: true,
        status: 200
      })
      assert.isTrue(hasBlockStub.calledOnceWith({ cid: CID, nonce: NONCE }))
    })

    it('should return has:false without a proof for a CID the node does not hold', async () => {
      const rpcData = {
        payload: {
          params: { endpoint: 'hasBlock', cid: CID, nonce: NONCE }
        }
      }
      sandbox.stub(uut.useCases.ipfs, 'hasBlock').resolves({ has: false })

      const result = await uut.hasBlock(rpcData)

      assert.deepEqual(result, {
        has: false,
        endpoint: 'hasBlock',
        success: true,
        status: 200
      })
      assert.notProperty(result, 'proof')
      assert.notProperty(result, 'blockCount')
    })

    it('should return 422 when cid is missing', async () => {
      const rpcData = {
        payload: {
          params: { endpoint: 'hasBlock', nonce: NONCE }
        }
      }

      const result = await uut.hasBlock(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, 'cid is required.')
      assert.equal(result.endpoint, 'hasBlock')
    })

    it('should return 422 when nonce is missing', async () => {
      const rpcData = {
        payload: {
          params: { endpoint: 'hasBlock', cid: CID }
        }
      }

      const result = await uut.hasBlock(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, 'nonce is required.')
      assert.equal(result.endpoint, 'hasBlock')
    })

    it('should propagate a 422 from the use case (e.g. an over-long nonce)', async () => {
      const rpcData = {
        payload: {
          params: { endpoint: 'hasBlock', cid: CID, nonce: NONCE }
        }
      }
      const err = new Error('nonce must be at most 256 characters. Received 257.')
      err.status = 422
      sandbox.stub(uut.useCases.ipfs, 'hasBlock').rejects(err)

      const result = await uut.hasBlock(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, err.message)
      assert.equal(result.endpoint, 'hasBlock')
    })

    it('should default to 422 when the error carries no status', async () => {
      const rpcData = {
        payload: {
          params: { endpoint: 'hasBlock', cid: CID, nonce: NONCE }
        }
      }
      sandbox.stub(uut.useCases.ipfs, 'hasBlock').throws(new Error('hasBlock error'))

      const result = await uut.hasBlock(rpcData)

      assert.equal(result.success, false)
      assert.equal(result.status, 422)
      assert.equal(result.message, 'hasBlock error')
      assert.equal(result.endpoint, 'hasBlock')
    })
  })
})
