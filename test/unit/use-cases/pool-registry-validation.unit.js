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
import mockData, { PAYOUT_ADDRESS, OTHER_ADDRESS, makeClaimTxDetails } from '../mocks/use-cases/ipfs-mock.js'
import config from '../../../config/index.js'

const CONTROLLER = 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr'
const POOL_A = 'bitcoincash:p0qvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvqc6rzpwlt'
const POOL_B = 'bitcoincash:pvg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zch7f55mh'
// The same P2SH32 payload as POOL_A, encoded for testnet. A poisoned epoch row
// must never be served, even if it somehow reached the epoch table.
const POOL_A_TESTNET = 'bchtest:p0qvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvqmajuea2e'
// The same P2PKH payload as PAYOUT_ADDRESS, encoded for testnet.
const TESTNET_PAYOUT_ADDRESS = 'bchtest:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9u0sut59ll'
const TXID_E0 = 'aa'.repeat(32)
const TXID_E1 = 'bb'.repeat(32)
const PAYMENT_TXID = 'cc'.repeat(32)
const CLAIM_TXID = 'dd'.repeat(32)

function epoch (registryTxid, poolAddress, validFromHeight, satsPerMb) {
  return { registryTxid, poolAddress, validFromHeight, satsPerMb, prevRegistryTxid: '0'.repeat(64) }
}

// Resolve exactly like the Mongo adapter: latest validFromHeight <= height.
// The registry mock exposes the same freshness metadata the real adapter does.
function makeRegistry (epochs, opts = {}) {
  const sorted = epochs.slice().sort((a, b) => a.validFromHeight - b.validFromHeight)
  const tipHeight = opts.tipHeight === undefined ? 1000000 : opts.tipHeight
  const registry = {
    enabled: opts.enabled === undefined ? true : opts.enabled,
    lastSyncAt: opts.lastSyncAt === undefined ? Date.now() : opts.lastSyncAt,
    lastSyncOk: true,
    lastError: null,
    maxStalenessMs: opts.maxStalenessMs || 900000,
    ensureFresh: opts.ensureFresh || (async () => false),
    getEpochAtHeight: async (height) => {
      let found = null
      for (const item of sorted) {
        if (item.validFromHeight <= height) found = item
      }
      return found
    },
    getCurrentEpoch: async () => {
      let found = null
      for (const item of sorted) {
        if (item.validFromHeight <= tipHeight) found = item
      }
      return found
    },
    list: async () => sorted
  }

  registry.getFreshness = () => ({
    lastSyncAt: registry.lastSyncAt,
    lastSyncOk: registry.lastSyncOk,
    lastError: registry.lastError,
    maxStalenessMs: registry.maxStalenessMs,
    stale: !registry.lastSyncAt || (Date.now() - registry.lastSyncAt) > registry.maxStalenessMs
  })
  registry.getStatus = () => ({
    lastSyncAt: registry.lastSyncAt,
    lastSyncOk: registry.lastSyncOk,
    lastError: registry.lastError,
    maxStalenessMs: registry.maxStalenessMs
  })

  if (opts.getBlockHeight) registry.getBlockHeight = opts.getBlockHeight

  return registry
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
      acceptBchPoolPayment: config.acceptBchPoolPayment,
      maxPinSize: config.maxPinSize
    }

    uut.config.payoutAddress = PAYOUT_ADDRESS
    uut.config.satsPerMb = 2000
    uut.config.acceptBchPayment = true
    uut.config.acceptBchPoolPayment = true
    uut.config.poolRegistryController = CONTROLLER
    uut.config.poolRegistryEnabled = true
  })

  afterEach(() => {
    sandbox.restore()
    Object.assign(config, originalConfig)
    // The adapters mock is a shared singleton; never leak a registry into the
    // next test.
    delete uut.adapters.poolRegistry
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

  // A registry double whose every method is a tripwire. It is installed while the
  // registry is meant to be unset, to prove the default-off path never consults it.
  function tripwireRegistry () {
    const boom = () => { throw new Error('the pool registry must not be consulted while POOL_REGISTRY_CONTROLLER is unset') }
    return {
      enabled: false,
      ensureFresh: boom,
      getCurrentEpoch: boom,
      getEpochAtHeight: boom,
      list: boom,
      getFreshness: boom,
      getStatus: boom,
      getBlockHeight: boom
    }
  }

  it('should include the PS010 floor fields in the payment-address response when the registry is unset', async () => {
    // Amended 2026-12-25: the response now carries minPaymentSats + pricingFormula
    // (PS010 §3.3 flat 4,000-sat minimum). Live harm on 12-25: an external client
    // computed a metered-only quote (1,780 sats for ~312 KB) from satsPerMb alone,
    // paid it to the pool, and was F5-rejected in a retry loop — the public
    // surface must publish the floor so clients quote correctly.
    uut.config.poolRegistryController = null
    uut.config.poolRegistryEnabled = false
    delete uut.adapters.poolRegistry

    const result = await uut.getPaymentAddress()

    assert.deepEqual(result, {
      address: PAYOUT_ADDRESS,
      satsPerMb: 2000,
      minPaymentSats: 4000,
      pricingFormula: 'required = max(ceil(fileSizeBytes / 1000000 * satsPerMb), minPaymentSats)'
    })
  })

  it('should serve the static mainnet config without ever consulting the registry when it is unset', async () => {
    uut.config.poolRegistryController = null
    uut.config.poolRegistryEnabled = false
    uut.adapters.poolRegistry = tripwireRegistry()

    assert.isFalse(uut._registryEnabled())
    const addr = await uut.getPaymentAddress()
    assert.equal(addr.address, PAYOUT_ADDRESS)
    assert.equal(addr.satsPerMb, 2000)
    assert.equal(addr.minPaymentSats, 4000)
    assert.deepEqual(await uut.getPoolRegistry(), { success: true, epochs: [] })
  })

  it('should fail closed on a testnet PAYOUT_ADDRESS at payment-address serving (registry unset)', async () => {
    uut.config.poolRegistryController = null
    uut.config.poolRegistryEnabled = false
    delete uut.adapters.poolRegistry
    uut.config.payoutAddress = TESTNET_PAYOUT_ADDRESS

    try {
      await uut.getPaymentAddress()

      assert.fail('Unexpected code path')
    } catch (err) {
      assert.equal(err.status, 503)
      assert.include(err.message, 'PAYOUT_ADDRESS is not a usable address')
      assert.include(err.message, 'not a mainnet (bitcoincash:) address')
      assert.include(err.message, 'mainnet only')
    }
  })

  it('should fail closed on a testnet pool address at payment-address serving (registry tier)', async () => {
    uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A_TESTNET, 900000, 2000)])

    try {
      await uut.getPaymentAddress()

      assert.fail('Unexpected code path')
    } catch (err) {
      assert.equal(err.status, 503)
      assert.include(err.message, 'pool address is not usable')
      assert.include(err.message, 'not a mainnet (bitcoincash:) address')
    }
  })

  it('should reject a claim priced by a testnet PAYOUT_ADDRESS on the default-off path', async () => {
    uut.config.poolRegistryController = null
    uut.config.poolRegistryEnabled = false
    delete uut.adapters.poolRegistry
    uut.config.payoutAddress = TESTNET_PAYOUT_ADDRESS

    const payment = paymentTx([pay(PAYOUT_ADDRESS, 2000)])
    stubClaim({ payment, claimHeight: 915000 })

    const result = await uut.processPinClaim(inObj())

    assert.equal(result.success, false)
    assert.include(result.details, 'F8')
    assert.include(result.details, 'mainnet')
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
      minPaymentSats: 4000,
      pricingFormula: 'required = max(ceil(fileSizeBytes / 1000000 * satsPerMb), minPaymentSats)',
      validFromHeight: 920000,
      registryTxid: TXID_E1
    })
  })

  it('should serve the epoch active at the chain tip, not a pre-announced future epoch', async () => {
    uut.adapters.poolRegistry = makeRegistry([
      epoch(TXID_E0, POOL_A, 900000, 2000),
      epoch(TXID_E1, POOL_B, 1000000, 4000)
    ], { tipHeight: 950000 })

    const result = await uut.getPaymentAddress()

    assert.deepEqual(result, {
      address: POOL_A,
      satsPerMb: 2000,
      minPaymentSats: 4000,
      pricingFormula: 'required = max(ceil(fileSizeBytes / 1000000 * satsPerMb), minPaymentSats)',
      validFromHeight: 900000,
      registryTxid: TXID_E0
    })
  })

  it('should return an empty pool-registry list when the registry is unset', async () => {
    uut.config.poolRegistryController = null
    uut.config.poolRegistryEnabled = false
    delete uut.adapters.poolRegistry

    const result = await uut.getPoolRegistry()

    assert.deepEqual(result, { success: true, epochs: [] })
  })

  it('should keep syncing and serving the registry and payment address when pool payments are disabled', async () => {
    uut.config.acceptBchPoolPayment = false
    const registry = makeRegistry([
      epoch(TXID_E0, POOL_A, 900000, 2000),
      epoch(TXID_E1, POOL_B, 920000, 3000)
    ])
    uut.adapters.poolRegistry = registry

    const paymentAddress = await uut.getPaymentAddress()
    const registryList = await uut.getPoolRegistry()

    assert.deepEqual(paymentAddress, {
      address: POOL_B,
      satsPerMb: 3000,
      minPaymentSats: 4000,
      pricingFormula: 'required = max(ceil(fileSizeBytes / 1000000 * satsPerMb), minPaymentSats)',
      validFromHeight: 920000,
      registryTxid: TXID_E1
    })
    assert.equal(registryList.success, true)
    assert.deepEqual(registryList.epochs.map(item => item.registryTxid), [TXID_E0, TXID_E1])
  })

  it('should reject a pool-tier claim with a distinct reason when pool payments are disabled', async () => {
    uut.config.acceptBchPoolPayment = false
    uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 2000)])
    const payment = paymentTx([pay(POOL_A, 2000)])
    stubClaim({ payment, claimHeight: 915000 })

    const result = await uut.processPinClaim(inObj())

    assert.equal(result.success, false)
    assert.include(result.details, 'Pool-tier BCH payments are disabled')
    assert.include(result.details, 'ACCEPT_BCH_POOL_PAYMENT=false')
    assert.include(result.details, POOL_A)
  })

  it('should use the Phase-1 static config for non-pool claims when pool payments are disabled', async () => {
    uut.config.acceptBchPoolPayment = false
    uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 2000)])
    const payment = paymentTx([pay(PAYOUT_ADDRESS, 2000)])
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
      assert.equal(captured.paymentKind, 'bch-payment')
      assert.equal(captured.payoutAddress, PAYOUT_ADDRESS)
      assert.isUndefined(captured.registryTxid)
      assert.equal(captured.satsPaid, 2000)
    } finally {
      uut.adapters.localdb.Pins = origPins
    }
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
    // The epoch rate (8000) deliberately differs from config.satsPerMb (2000),
    // so a validator that ignores epoch.satsPerMb cannot pass this test.
    uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 8000)])
    const claim = makeClaimTx({ paymentTxid: PAYMENT_TXID, claimTxid: CLAIM_TXID, claimHeight: 915000, confirmations: 3 })
    const intakeFacts = {
      paymentKind: 'bch-pool',
      registryTxid: TXID_E0,
      epochValidFromHeight: 900000,
      epochSatsPerMb: 8000,
      payoutAddress: POOL_A
    }

    // 1,000,000 bytes at 8000 sats/MB requires 8000 sats; 98% floor = 7840.
    // At the config rate (2000) the flat 4,000-sat minimum would apply instead.
    const accepted = await uut.validateSizeAndPayment({ ...intakeFacts, fileSize: 1000000, satsPaid: 7840, claimTxDetails: claim })
    const rejected = await uut.validateSizeAndPayment({ ...intakeFacts, fileSize: 1000000, satsPaid: 7839, claimTxDetails: claim })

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

  it('should resolve a blockhash-only captured claim through the block-header API', async () => {
    // Unmodified real capture: it carries blockhash + confirmations, no
    // blockheight. This is the fixture that used to be rejected as F3.
    const claim = mockData.claimValidTxDetails01
    assert.notProperty(claim, 'blockheight')

    uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 2000)])
    const getBlockHeader = sandbox.stub(uut.wallet.bchjs.Blockchain, 'getBlockHeader')
      .withArgs(claim.blockhash)
      .resolves({ height: 915000 })

    assert.equal(await uut._claimHeight(claim), 915000)
    // Memoised: a second resolution of the same blockhash does not call again.
    assert.equal(await uut._claimHeight(claim), 915000)
    assert.isTrue(getBlockHeader.calledOnce)

    const resolution = await uut._resolveRegistryEpoch(claim)
    assert.equal(resolution.height, 915000)
    assert.equal(resolution.epoch.registryTxid, TXID_E0)
  })

  it('should fail closed with a distinct F3 reason when blockhash height resolution fails', async () => {
    const claim = mockData.claimValidTxDetails01
    uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 2000)])
    sandbox.stub(uut.wallet.bchjs.Blockchain, 'getBlockHeader').rejects(new Error('header unavailable'))

    const resolution = await uut._resolveRegistryEpoch(claim)

    assert.property(resolution, 'error')
    assert.include(resolution.error, 'F3')
    assert.include(resolution.error, 'blockhash')
    assert.include(resolution.error, 'could not be resolved')
  })

  it('should reject with F10 when the last successful registry sync is stale', async () => {
    uut.adapters.poolRegistry = makeRegistry(
      [epoch(TXID_E0, POOL_A, 900000, 2000)],
      { lastSyncAt: Date.now() - 10000, maxStalenessMs: 1000 }
    )
    const payment = paymentTx([pay(POOL_A, 2000)])
    stubClaim({ payment, claimHeight: 915000 })

    const result = await uut.processPinClaim(inObj())

    assert.equal(result.success, false)
    assert.include(result.details, 'F10')
    assert.include(result.details, 'stale')
  })

  it('should return 503 from the payment-address endpoint when the chain tip is unknown', async () => {
    const registry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 2000)])
    registry.getCurrentEpoch = async () => {
      const err = new Error('tip unavailable')
      err.code = 'POOL_REGISTRY_TIP_UNKNOWN'
      throw err
    }
    uut.adapters.poolRegistry = registry

    try {
      await uut.getPaymentAddress()
      assert.fail('Unexpected code path')
    } catch (err) {
      assert.equal(err.status, 503)
      assert.include(err.message, 'chain tip')
    }
  })

  describe('#retry validation', () => {
    const CID = 'bafybeicd455l7c6mxiogptqcg6md474qmzzmzobgzu4vfms4wnek2hxguy'

    function makePinRecord (overrides = {}) {
      return {
        cid: CID,
        filename: 'test.txt',
        claimTxid: CLAIM_TXID,
        paymentKind: 'bch-pool',
        registryTxid: TXID_E0,
        epochValidFromHeight: 900000,
        epochSatsPerMb: 2000,
        payoutAddress: POOL_A,
        satsPaid: 4000,
        dataPinned: false,
        save: sandbox.stub().resolves(true),
        ...overrides
      }
    }

    function stubPinSuccess () {
      sandbox.stub(uut, '_getCidWithTimeout').resolves(1000000)
      sandbox.stub(uut, '_pinOnNode').resolves()
      sandbox.stub(uut, '_mirrorToLighthouse').resolves(null)
      sandbox.stub(uut, '_provideCid').resolves()
    }

    function stubDeleteTracking () {
      const deleteOne = sandbox.stub().resolves(true)
      sandbox.stub(uut.adapters.localdb.Pins, 'findOne').resolves({ deleteOne })
      return deleteOne
    }

    it('should not delete a paid claim when ensureFresh throws during retry', async () => {
      const ensureFresh = sandbox.stub().rejects(new Error('registry down'))
      uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 2000)], { ensureFresh })
      stubPinSuccess()
      const deleteOne = stubDeleteTracking()

      // A legacy/partial registry record with no stored rate. The retry path
      // must fail non-definitively and keep the paid record, never re-resolve.
      const pinData = makePinRecord({ epochSatsPerMb: undefined })

      const result = await uut._tryToGetCid({ pinData })

      assert.isFalse(result)
      assert.isFalse(deleteOne.called)
      assert.isFalse(ensureFresh.called)
    })

    it('should keep the intake verdict when the epoch rate changes after intake', async () => {
      // The registry now says 5000 sats/MB; the claim was accepted at 2000.
      uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E1, POOL_B, 920000, 5000)])
      stubPinSuccess()
      const deleteOne = stubDeleteTracking()
      const pinData = makePinRecord({
        registryTxid: TXID_E1,
        epochValidFromHeight: 920000,
        epochSatsPerMb: 2000,
        payoutAddress: POOL_A,
        satsPaid: 4000
      })

      const result = await uut._tryToGetCid({ pinData })

      assert.isTrue(result)
      assert.isFalse(deleteOne.called)
      assert.isTrue(pinData.save.calledOnce)
      assert.isTrue(pinData.dataPinned)
    })

    it('should not re-price a bch-pool record when the registry is disabled after intake', async () => {
      uut.config.poolRegistryController = null
      uut.config.poolRegistryEnabled = false
      uut.config.satsPerMb = 10000
      uut.config.payoutAddress = OTHER_ADDRESS
      uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 2000)], { enabled: false })
      stubPinSuccess()
      const deleteOne = stubDeleteTracking()
      const pinData = makePinRecord({ satsPaid: 4000 })

      const result = await uut._tryToGetCid({ pinData })

      assert.isTrue(result)
      assert.isFalse(deleteOne.called)
      assert.isTrue(pinData.dataPinned)
    })

    it('should still delete a registry record for a definitive payment failure', async () => {
      uut.adapters.poolRegistry = makeRegistry([epoch(TXID_E0, POOL_A, 900000, 2000)])
      stubPinSuccess()
      const deleteOne = stubDeleteTracking()
      const pinData = makePinRecord({ satsPaid: 100 })

      const result = await uut._tryToGetCid({ pinData })

      assert.isFalse(result)
      assert.isTrue(deleteOne.calledOnce)
    })
  })
})
