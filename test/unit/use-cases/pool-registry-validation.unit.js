/*
  Hermetic unit tests for the opt-in pool-registry validation tier.

  No network and no live Mongo: the registry is a small in-memory epoch table,
  the wallet's TX fetch is stubbed, and the Pins model is replaced for the one
  acceptance test that persists a record.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Local libraries
import IpfsUseCases from '../../../src/use-cases/ipfs.js'
import adapters from '../mocks/adapters/index.js'
import { PAYOUT_ADDRESS, OTHER_ADDRESS, makeClaimTxDetails } from '../mocks/use-cases/ipfs-mock.js'
import config from '../../../config/index.js'

const CONTROLLER = 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr'
const POOL_A = 'bitcoincash:pzypdf3wv89zy75mvjj4aetn63nq8sc3cufmnkzzjq'
const POOL_B = 'bitcoincash:pvg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zch7f55mh'
const TXID_E0 = 'aa'.repeat(32)
const TXID_E1 = 'bb'.repeat(32)
const PAYMENT_TXID = 'cc'.repeat(32)
const CLAIM_TXID = 'dd'.repeat(32)

function epoch (registryTxid, poolAddress, validFromHeight, satsPerMb) {
  return { registryTxid, poolAddress, validFromHeight, satsPerMb, prevRegistryTxid: '0'.repeat(64) }
}

// Resolve exactly like the Mongo adapter: latest validFromHeight <= height.
function makeRegistry (epochs) {
  const sorted = epochs.slice().sort((a, b) => a.validFromHeight - b.validFromHeight)
  return {
    ensureFresh: async () => false,
    getEpochAtHeight: async (height) => {
      let found = null
      for (const item of sorted) {
        if (item.validFromHeight <= height) found = item
      }
      return found
    },
    getCurrentEpoch: async () => sorted[sorted.length - 1] || null,
    list: async () => sorted
  }
}

// Payment TX values are in BCH, as bch-js reports them.
function paymentTx (outputs, txid = PAYMENT_TXID) {
  return {
    txid,
    vin: [{ address: CONTROLLER, value: 0.01 }],
    vout: outputs.map((output, n) => ({
      value: output.value,
      n,
      scriptPubKey: { addresses: [output.address] }
    })),
    confirmations: 3
  }
}

function pay (address, sats) {
  return { address, value: sats / 100000000 }
}

// Claim TX fixture: a real PS010 claim OP_RETURN whose field 2 names the
// payment txid (so the P2 claim-txid binding passes), pinned to the confirmed
// height the registry tier resolves against.
function makeClaimTx ({ paymentTxid, claimTxid = CLAIM_TXID, claimHeight, confirmations }) {
  const claim = makeClaimTxDetails({ paymentTxid, claimTxid })
  claim.blockheight = claimHeight
  claim.confirmations = confirmations
  return claim
}

describe('#pool-registry-validation', () => {
  let uut
  let sandbox
  let originalConfig

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    uut = new IpfsUseCases({ adapters })

    originalConfig = {
      payoutAddress: config.payoutAddress,
      satsPerMb: config.satsPerMb,
      poolRegistryController: config.poolRegistryController,
      poolRegistryEnabled: config.poolRegistryEnabled,
      acceptBchPayment: config.acceptBchPayment,
      maxPinSize: config.maxPinSize
    }

    uut.config.payoutAddress = PAYOUT_ADDRESS
    uut.config.satsPerMb = 2000
    uut.config.acceptBchPayment = true
    uut.config.poolRegistryController = CONTROLLER
    uut.config.poolRegistryEnabled = true
  })

  afterEach(() => {
    sandbox.restore()
    Object.assign(config, originalConfig)
  })

  function stubClaim ({ payment, claimHeight = 915000, confirmations = 3, claimTxid = CLAIM_TXID }) {
    const claim = makeClaimTx({ paymentTxid: payment.txid, claimTxid, claimHeight, confirmations })

    sandbox.stub(uut.wallet.bchjs.Util, 'sleep').resolves()
    sandbox.stub(uut.wallet, 'getTxData')
      .onCall(0).resolves([payment])
      .onCall(1).resolves([claim])

    return claim
  }

  function inObj (paymentTxid = PAYMENT_TXID) {
    return {
      proofOfBurnTxid: paymentTxid,
      cid: 'bafybeicd455l7c6mxiogptqcg6md474qmzzmzobgzu4vfms4wnek2hxguy',
      claimTxid: CLAIM_TXID,
      filename: 'test.txt',
      address: 'fake-address'
    }
  }

  it('should keep the Phase-1 payment-address response byte-identical when the registry is unset', async () => {
    uut.config.poolRegistryController = null
    uut.config.poolRegistryEnabled = false
    delete uut.adapters.poolRegistry

    const result = await uut.getPaymentAddress()

    assert.deepEqual(result, { address: PAYOUT_ADDRESS, satsPerMb: 2000 })
  })

  it('should return the current epoch from the payment-address endpoint when the registry is enabled', async () => {
    uut.adapters.poolRegistry = makeRegistry([
      epoch(TXID_E0, POOL_A, 900000, 2000),
      epoch(TXID_E1, POOL_B, 920000, 3000)
    ])

    const result = await uut.getPaymentAddress()

    assert.deepEqual(result, {
      address: POOL_B,
      satsPerMb: 3000,
      validFromHeight: 920000,
      registryTxid: TXID_E1
    })
  })

  it('should return an empty pool-registry list when the registry is unset', async () => {
    uut.config.poolRegistryController = null
    uut.config.poolRegistryEnabled = false

    const result = await uut.getPoolRegistry()

    assert.deepEqual(result, { success: true, epochs: [] })
  })

  it('should reject an unconfirmed claim in the registry tier', async () => {
    uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 2000)])
    const payment = paymentTx([pay(POOL_A, 2000)])
    stubClaim({ payment, claimHeight: undefined, confirmations: 0 })

    const result = await uut.processPinClaim(inObj())

    assert.equal(result.success, false)
    assert.include(result.details, 'F3')
    assert.include(result.details, 'not confirmed')
  })

  it('should reject a claim when no epoch is active at its block height', async () => {
    uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 2000)])
    const payment = paymentTx([pay(POOL_A, 2000)])
    stubClaim({ payment, claimHeight: 899999 })

    const result = await uut.processPinClaim(inObj())

    assert.equal(result.success, false)
    assert.include(result.details, 'F3')
    assert.include(result.details, 'No pool-registry epoch')
    assert.include(result.details, '899999')
  })

  it('should reject a payment to the wrong epoch address and name the expected pool address + height', async () => {
    uut.adapters.poolRegistry = makeRegistry([
      epoch(TXID_E0, POOL_A, 900000, 2000),
      epoch(TXID_E1, POOL_B, 920000, 3000)
    ])
    // Height 915000 resolves epoch E0 (POOL_A), but the payment pays E1's pool.
    const payment = paymentTx([pay(POOL_B, 3000)])
    stubClaim({ payment, claimHeight: 915000 })

    const result = await uut.processPinClaim(inObj())

    assert.equal(result.success, false)
    assert.include(result.details, 'F3')
    assert.include(result.details, POOL_A)
    assert.include(result.details, 'claim block height 915000')
    assert.notInclude(result.details, POOL_B)
  })

  it('should never resolve an epoch for a claim height before its validFromHeight', async () => {
    uut.adapters.poolRegistry = makeRegistry([
      epoch(TXID_E0, POOL_A, 900000, 2000),
      epoch(TXID_E1, POOL_B, 920000, 3000)
    ])
    // One block before E1 starts: the claim still belongs to E0, so a payment
    // to E1's pool must fail rather than being matched against the future epoch.
    const payment = paymentTx([pay(POOL_B, 3000)])
    stubClaim({ payment, claimHeight: 919999 })

    const result = await uut.processPinClaim(inObj())

    assert.equal(result.success, false)
    assert.include(result.details, 'F3')
    assert.include(result.details, POOL_A)
    assert.include(result.details, 'claim block height 919999')
  })

  it('should accept multiple outputs to the epoch pool and ignore change', async () => {
    const registryTxid = TXID_E0
    uut.adapters.poolRegistry = makeRegistry([epoch(registryTxid, POOL_A, 900000, 2000)])
    const payment = paymentTx([
      pay(POOL_A, 2000),
      pay(POOL_A, 1000),
      pay(OTHER_ADDRESS, 480000)
    ])
    stubClaim({ payment, claimHeight: 915000 })
    sandbox.stub(uut, 'handleRenewal').resolves(true)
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
      const result = await uut.processPinClaim(inObj())

      assert.equal(result.success, true)
      assert.equal(captured.paymentKind, 'bch-pool')
      assert.equal(captured.satsPaid, 3000)
      assert.equal(captured.payoutAddress, POOL_A)
      assert.equal(captured.registryTxid, registryTxid)
      assert.equal(captured.epochValidFromHeight, 900000)
    } finally {
      uut.adapters.localdb.Pins = origPins
    }
  })

  it('should price historical claims at the epoch rate with the 98% tolerance boundary', async () => {
    uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 2000)])
    const claim = makeClaimTx({ paymentTxid: PAYMENT_TXID, claimTxid: CLAIM_TXID, claimHeight: 915000, confirmations: 3 })

    // 1,000,000 bytes at 2000 sats/MB requires 2000 sats; 98% floor = 1960.
    const accepted = await uut.validateSizeAndPayment({ fileSize: 1000000, satsPaid: 1960, claimTxDetails: claim })
    const rejected = await uut.validateSizeAndPayment({ fileSize: 1000000, satsPaid: 1959, claimTxDetails: claim })

    assert.isTrue(accepted)
    assert.isFalse(rejected)
  })

  it('should fail closed when the registry is configured but its adapter is unavailable', async () => {
    delete uut.adapters.poolRegistry
    const payment = paymentTx([pay(POOL_A, 2000)])
    stubClaim({ payment })

    const result = await uut.processPinClaim(inObj())

    assert.equal(result.success, false)
    assert.include(result.details, 'F7')
    assert.include(result.details, 'registry adapter is unavailable')
  })
})
