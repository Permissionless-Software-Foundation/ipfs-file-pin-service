/*
  Hermetic unit tests for the PS010 pool-registry adapter.

  No network and no live Mongo: the wallet is a plain mock, and the Mongoose
  model is replaced with a small in-memory implementation of the query surface
  the adapter uses.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Shared PS010 codec (the production decoder is imported, never copied).
import { encodeAnnouncement } from 'psffpp-payments/lib/pool-registry/index.js'

// Local libraries
import PoolRegistry from '../../../src/adapters/pool-registry.js'
import { decodeCashAddress } from '../../../src/use-cases/bch-payment.js'

const ZERO_TXID = '0'.repeat(64)
const CONTROLLER = 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr'
const OTHER_ADDRESS = 'bitcoincash:qqkg30ryje97al52htqwvveha538y7gttywut3cdqv'
// A genuine P2SH32 pool deposit address (32-byte hash of 0xc0).
const POOL_A = 'bitcoincash:p0qvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvqc6rzpwlt'
const POOL_B = 'bitcoincash:pvg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zch7f55mh'
// A valid P2SH20 address, used only to prove a non-P2SH32 announcement is rejected.
const POOL_P2SH20 = 'bitcoincash:prq0lmsqqqqqqqqqqqqqqqqqqqqqqqqqqq4newya47'
// The same P2SH32 pool payload as POOL_A, encoded for testnet. The shared PS010
// codec accepts it, so intake is the only place that can reject it.
const POOL_A_TESTNET = 'bchtest:p0qvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvqmajuea2e'

// The same P2PKH payload as CONTROLLER, encoded for testnet. decodeCashAddress()
// accepts it and it derives the IDENTICAL P2PKH locking script, which is exactly
// why the controller is mainnet-gated at startup instead of at auth time.
const CONTROLLER_TESTNET = 'bchtest:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9u0sut59ll'
const TXID_GENESIS = '11'.repeat(32)
const TXID_CHILD = '22'.repeat(32)
const TXID_OTHER_CHILD = '33'.repeat(32)

// In-memory Mongoose model double. It implements exactly the calls the adapter
// makes: find().sort(), findOne().sort(), findOneAndUpdate(), deleteMany().
class FakeModel {
  constructor (docs = []) {
    this.docs = docs.map(doc => ({ ...doc }))
  }

  _matches (doc, query) {
    if (query.registryTxid !== undefined) return doc.registryTxid === query.registryTxid
    if (query.validFromHeight && query.validFromHeight.$lte !== undefined) {
      return doc.validFromHeight <= query.validFromHeight.$lte
    }
    return true
  }

  find (query = {}) {
    const matched = this.docs.filter(doc => this._matches(doc, query))
    return {
      sort: (order) => {
        const key = Object.keys(order)[0]
        const direction = order[key]
        return matched.slice().sort((a, b) => (a[key] - b[key]) * direction)
      }
    }
  }

  findOne (query = {}) {
    const matched = this.docs.filter(item => this._matches(item, query))
    return {
      sort: (order) => {
        const key = Object.keys(order)[0]
        const direction = order[key]
        const doc = matched.slice().sort((a, b) => (a[key] - b[key]) * direction)[0]
        return doc ? { ...doc } : null
      },
      then: (resolve, reject) => Promise.resolve(matched[0] ? { ...matched[0] } : null).then(resolve, reject)
    }
  }

  async findOneAndUpdate (query, update) {
    const index = this.docs.findIndex(doc => this._matches(doc, query))
    if (index === -1) {
      this.docs.push({ ...update })
      return { ...update }
    }
    this.docs[index] = { ...this.docs[index], ...update }
    return { ...this.docs[index] }
  }

  async deleteMany (query) {
    const before = this.docs.length
    this.docs = this.docs.filter(doc => !this._matches(doc, query))
    return { deletedCount: before - this.docs.length }
  }
}

function makeWallet (state) {
  return {
    async getTransactions () {
      if (state.historyError) throw new Error(state.historyError)
      return Array.isArray(state.history) ? state.history.slice() : state.history
    },
    async getTxData (txids) {
      if (state.txDataCalls) state.txDataCalls.push(txids.slice())
      if (state.txDataError) throw new Error(state.txDataError)
      return state.txs.filter(tx => txids.includes(tx.txid))
    },
    bchjs: {
      Blockchain: {
        async getBlockCount () {
          if (state.tipError) throw new Error(state.tipError)
          return state.tipHeight === undefined ? 1000000 : state.tipHeight
        },
        async getBlockHeader (blockhash) {
          if (state.headerError) throw new Error(state.headerError)
          const height = state.blockHeaders && state.blockHeaders[blockhash]
          if (height === undefined) throw new Error(`block header not found: ${blockhash}`)
          return { hash: blockhash, height }
        }
      }
    }
  }
}

function parentTxidFor (txid) {
  // A deterministic parent txid for each announcement, so a fixture never
  // accidentally spends from another fixture's parent.
  return `55${txid.slice(2)}`
}

function p2pkhScript (address) {
  return `76a914${decodeCashAddress(address).hash}88ac`
}

function parentTx ({ txid, address = CONTROLLER, scriptHex }) {
  return {
    txid,
    vin: [{ txid: ZERO_TXID, vout: 0 }],
    vout: [{ n: 0, scriptPubKey: { hex: scriptHex || p2pkhScript(address) } }]
  }
}

function announcementTx ({
  txid,
  height,
  controller = CONTROLLER,
  parentAddress = controller,
  parentTxid = parentTxidFor(txid),
  poolCashAddr = POOL_A,
  validFromHeight = 900000,
  satsPerMb = 2000,
  prevRegistryTxid = ZERO_TXID
}) {
  const { scriptHex } = encodeAnnouncement({ poolCashAddr, validFromHeight, satsPerMb, prevRegistryTxid })

  return {
    txid,
    height,
    // `address` is what the API reports. Auth must ignore it and use the parent
    // output's script instead. `_parentAddress` is fixture metadata for
    // parentsFor(); it is not part of the transaction shape the adapter reads.
    vin: [{ txid: parentTxid, vout: 0, address: controller }],
    vout: [{ scriptPubKey: { hex: scriptHex } }],
    _parentAddress: parentAddress
  }
}

// Build the parent TXs a set of fixtures spends from, unless the test provides
// a custom parent with the same txid or deliberately omits the parent.
function parentsFor (txs) {
  const parents = []
  for (const tx of txs) {
    const vin = tx.vin && tx.vin[0]
    if (!vin || !vin.txid) continue
    if (txs.some(item => item.txid === vin.txid) || parents.some(item => item.txid === vin.txid)) continue
    parents.push(parentTx({ txid: vin.txid, address: tx._parentAddress || vin.address || CONTROLLER }))
  }
  return parents
}

function registryConfig (overrides = {}) {
  return {
    poolRegistryController: CONTROLLER,
    poolRegistrySyncMs: 300000,
    poolRegistryHistoryFrom: 0,
    poolRegistrySeed: null,
    ...overrides
  }
}

describe('#pool-registry-adapter', () => {
  let sandbox
  let errorStub

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    errorStub = sandbox.stub(console, 'error')
  })

  afterEach(() => {
    sandbox.restore()
  })

  function build ({ history = [], txs = [], config = registryConfig(), docs = [], walletState = {} } = {}) {
    // Supply the parent TX each fixture's first input spends, unless the test
    // deliberately omits it or supplies its own (for example the spoof case).
    const autoParents = walletState.omitParents ? [] : parentsFor(txs)
    const state = { history, txs: [...txs, ...autoParents], ...walletState }
    const Model = new FakeModel(docs)
    const uut = new PoolRegistry({ config, Model, wallet: makeWallet(state) })
    return { uut, Model, state }
  }

  it('should be inert when POOL_REGISTRY_CONTROLLER is unset', async () => {
    const { uut } = build({ config: registryConfig({ poolRegistryController: null }) })

    assert.isFalse(uut.enabled)
    const result = await uut.syncFromAuthority()
    assert.isFalse(result.enabled)
    assert.deepEqual(await uut.list(), [])
    assert.isNull(await uut.getCurrentEpoch())
    assert.isNull(await uut.getEpochAtHeight(900000))
  })

  it('should sync a genesis + chained announcement and resolve epoch boundaries', async () => {
    const genesis = announcementTx({
      txid: TXID_GENESIS,
      height: 100,
      poolCashAddr: POOL_A,
      validFromHeight: 900000,
      satsPerMb: 2000
    })
    const child = announcementTx({
      txid: TXID_CHILD,
      height: 200,
      poolCashAddr: POOL_B,
      validFromHeight: 920000,
      satsPerMb: 3000,
      prevRegistryTxid: TXID_GENESIS
    })

    // Deliberately newest-first, like a wallet address history.
    const { uut } = build({ history: [{ tx_hash: TXID_CHILD, height: 200 }, { tx_hash: TXID_GENESIS, height: 100 }], txs: [child, genesis] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 2)
    assert.deepEqual((await uut.list()).map(epoch => epoch.registryTxid), [TXID_GENESIS, TXID_CHILD])

    // Epoch interval is [H_i, H_{i+1}); the latest epoch is unbounded.
    assert.isNull(await uut.getEpochAtHeight(899999))
    assert.equal((await uut.getEpochAtHeight(900000)).registryTxid, TXID_GENESIS)
    assert.equal((await uut.getEpochAtHeight(919999)).registryTxid, TXID_GENESIS)
    assert.equal((await uut.getEpochAtHeight(920000)).registryTxid, TXID_CHILD)
    assert.equal((await uut.getEpochAtHeight(9999999)).registryTxid, TXID_CHILD)

    assert.equal((await uut.getCurrentEpoch()).registryTxid, TXID_CHILD)
  })

  it('should reject an announcement whose first vin is not the configured controller', async () => {
    const tx = announcementTx({ txid: TXID_GENESIS, height: 100, controller: OTHER_ADDRESS })
    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 100 }], txs: [tx] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/first input is not the configured controller/)))
  })

  it('should reject a controller that appears only in a later vin', async () => {
    const tx = announcementTx({ txid: TXID_GENESIS, height: 100, controller: OTHER_ADDRESS })
    // The controller is present, but not as the first input's prevout address.
    tx.vin.push({ txid: parentTxidFor(TXID_CHILD), vout: 0, address: CONTROLLER })
    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 100 }], txs: [tx] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/first input is not the configured controller/)))
  })

  it('should accept an announcement whose first input spends the controller P2PKH script', async () => {
    const tx = announcementTx({ txid: TXID_GENESIS, height: 100 })
    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 100 }], txs: [tx] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 1)
    assert.equal((await uut.list())[0].registryTxid, TXID_GENESIS)
    assert.isFalse(errorStub.calledWithMatch(sinon.match(/could not be fetched/)))
  })

  it('should reject a first input whose parent script belongs to another address', async () => {
    const tx = announcementTx({ txid: TXID_GENESIS, height: 100, parentAddress: OTHER_ADDRESS })
    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 100 }], txs: [tx] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/first input is not the configured controller/)))
  })

  it('should reject and log an announcement whose parent TX cannot be fetched', async () => {
    const tx = announcementTx({ txid: TXID_GENESIS, height: 100 })
    const { uut } = build({
      history: [{ tx_hash: TXID_GENESIS, height: 100 }],
      txs: [tx],
      walletState: { omitParents: true }
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/parent TX .* could not be fetched/)))
  })

  it('should memoise parent lookups within one sync pass', async () => {
    const sharedParent = '66'.repeat(32)
    const genesis = announcementTx({ txid: TXID_GENESIS, height: 100, parentTxid: sharedParent })
    const child = announcementTx({
      txid: TXID_CHILD,
      height: 200,
      parentTxid: sharedParent,
      validFromHeight: 920000,
      prevRegistryTxid: TXID_GENESIS
    })
    const { uut, state } = build({
      history: [{ tx_hash: TXID_GENESIS, height: 100 }, { tx_hash: TXID_CHILD, height: 200 }],
      txs: [genesis, child],
      walletState: { txDataCalls: [] }
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 2)
    assert.equal(state.txDataCalls.filter(txids => txids.length === 1 && txids[0] === sharedParent).length, 1)
  })

  it('should reject an API-claimed controller address when the parent script says otherwise', async () => {
    const tx = announcementTx({
      txid: TXID_GENESIS,
      height: 100,
      controller: CONTROLLER,
      parentAddress: OTHER_ADDRESS
    })
    // The spoof: the API insists the first input is the controller, but the
    // parent output it actually spends pays another address.
    assert.equal(tx.vin[0].address, CONTROLLER)

    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 100 }], txs: [tx] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/first input is not the configured controller/)))
  })

  it('should reject a second child of the same tip (fork)', async () => {
    const genesis = announcementTx({ txid: TXID_GENESIS, height: 100, validFromHeight: 900000 })
    const child = announcementTx({
      txid: TXID_CHILD,
      height: 200,
      validFromHeight: 920000,
      prevRegistryTxid: TXID_GENESIS
    })
    const fork = announcementTx({
      txid: TXID_OTHER_CHILD,
      height: 201,
      validFromHeight: 930000,
      prevRegistryTxid: TXID_GENESIS
    })

    const { uut } = build({
      history: [
        { tx_hash: TXID_GENESIS, height: 100 },
        { tx_hash: TXID_CHILD, height: 200 },
        { tx_hash: TXID_OTHER_CHILD, height: 201 }
      ],
      txs: [genesis, child, fork]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 2)
    assert.deepEqual((await uut.list()).map(epoch => epoch.registryTxid), [TXID_GENESIS, TXID_CHILD])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/forked tip/)))
  })

  it('should reject a chain gap (unknown parent)', async () => {
    const child = announcementTx({
      txid: TXID_CHILD,
      height: 200,
      validFromHeight: 920000,
      prevRegistryTxid: '44'.repeat(32)
    })
    const { uut } = build({ history: [{ tx_hash: TXID_CHILD, height: 200 }], txs: [child] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/chain gap or unknown parent/)))
  })

  it('should reject a PSP1 announcement whose pool address is P2PKH', async () => {
    const tx = announcementTx({ txid: TXID_GENESIS, height: 100, poolCashAddr: CONTROLLER })
    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 100 }], txs: [tx] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/poolCashAddr must be a P2SH32 address/)))
  })

  it('should reject a PSP1 announcement whose pool address is P2SH20', async () => {
    const tx = announcementTx({ txid: TXID_GENESIS, height: 100, poolCashAddr: POOL_P2SH20 })
    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 100 }], txs: [tx] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/poolCashAddr must be a P2SH32 address/)))
  })

  it('should reject a PSP1 announcement whose pool address is testnet/chipnet (mainnet only)', async () => {
    const tx = announcementTx({ txid: TXID_GENESIS, height: 100, poolCashAddr: POOL_A_TESTNET })
    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 100 }], txs: [tx] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/not a mainnet \(bitcoincash:\) address/)))
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/bchtest/)))
  })

  it('should refuse a testnet-encoded controller at startup (mainnet only)', () => {
    // A bchtest: address with the same 20-byte hash derives the same P2PKH
    // script, so it would satisfy _isAuthorised() if it were ever accepted. The
    // gate is therefore at construction: such a controller cannot be configured
    // at all, and the auth path is never reached with one.
    assert.equal(
      p2pkhScript(CONTROLLER_TESTNET),
      p2pkhScript(CONTROLLER),
      'fixture assumption: the testnet controller must derive the same P2PKH script'
    )

    assert.throws(
      () => build({ config: registryConfig({ poolRegistryController: CONTROLLER_TESTNET }) }),
      /POOL_REGISTRY_CONTROLLER must be a mainnet-only \(bitcoincash:\) P2PKH address.*mainnet only/
    )
  })

  it('should refuse a non-mainnet bootstrap seed pool address at startup', () => {
    assert.throws(
      () => build({
        config: registryConfig({
          poolRegistrySeed: { address: POOL_A_TESTNET, validFromHeight: 500, satsPerMb: 1000 }
        })
      }),
      /POOL_REGISTRY_SEED_ADDRESS must be a mainnet pool address.*mainnet only/
    )
  })

  it('should skip and log a malformed PSP1 record', async () => {
    const malformed = {
      txid: TXID_GENESIS,
      height: 100,
      vin: [{ address: CONTROLLER }],
      // PSP1 detection prefix but no complete field set.
      vout: [{ scriptPubKey: { hex: '6a0450535031' } }]
    }
    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 100 }], txs: [malformed] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/malformed PSP1 announcement/)))
  })

  it('should skip and log an unknown PSP1 version', async () => {
    const tx = announcementTx({ txid: TXID_GENESIS, height: 100 })
    // The version push is the byte after the PSP1 push: ...50535031 01 01.
    const badVersion = tx.vout[0].scriptPubKey.hex.replace('6a04505350310101', '6a04505350310102')
    tx.vout[0].scriptPubKey.hex = badVersion

    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 100 }], txs: [tx] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/malformed PSP1 announcement.*Unknown PSP1 version/)))
  })

  it('should reject a satsPerMb above the safe-integer bound', async () => {
    const tx = announcementTx({
      txid: TXID_GENESIS,
      height: 100,
      satsPerMb: BigInt(Number.MAX_SAFE_INTEGER) + 1n
    })
    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 100 }], txs: [tx] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/invalid PSP1 record.*satsPerMb/)))
  })

  it('should never leave the bootstrap seed authoritative after a successful on-chain sync', async () => {
    const config = registryConfig({
      poolRegistrySeed: { address: POOL_A, validFromHeight: 500, satsPerMb: 1000 }
    })

    // A seed row already in Mongo must be removed by the first successful sync,
    // even when the authority has no announcements yet. A seed must never keep
    // validating claims forever after live sync has proven it is not the chain.
    const seedDoc = {
      registryTxid: 'seed',
      poolAddress: POOL_A,
      validFromHeight: 500,
      satsPerMb: 1000,
      prevRegistryTxid: ZERO_TXID,
      height: 500,
      isSeed: true
    }
    const { uut, state } = build({ config, docs: [seedDoc] })

    assert.equal((await uut.list())[0].isSeed, true)
    assert.equal((await uut.getEpochAtHeight(600)).registryTxid, 'seed')

    await uut.syncFromAuthority()
    let epochs = await uut.list()
    assert.deepEqual(epochs, [])
    assert.isNull(await uut.getCurrentEpoch())
    assert.isNull(await uut.getEpochAtHeight(600))

    // A real on-chain announcement then becomes authoritative.
    state.history = [{ tx_hash: TXID_GENESIS, height: 900 }]
    const genesis = announcementTx({ txid: TXID_GENESIS, height: 900, validFromHeight: 900000 })
    state.txs = [genesis, ...parentsFor([genesis])]

    await uut.syncFromAuthority()
    epochs = await uut.list()
    assert.equal(epochs.length, 1)
    assert.equal(epochs[0].registryTxid, TXID_GENESIS)
    assert.isFalse(epochs[0].isSeed)
  })

  it('should never resolve a seed row when on-chain epochs already exist', async () => {
    const seedDoc = {
      registryTxid: 'seed',
      poolAddress: POOL_B,
      validFromHeight: 950000,
      satsPerMb: 9999,
      prevRegistryTxid: ZERO_TXID,
      height: 950000,
      isSeed: true
    }
    const genesisDoc = {
      registryTxid: TXID_GENESIS,
      poolAddress: POOL_A,
      validFromHeight: 900000,
      satsPerMb: 2000,
      prevRegistryTxid: ZERO_TXID,
      height: 100,
      isSeed: false
    }
    const { uut } = build({
      docs: [seedDoc, genesisDoc],
      walletState: { tipHeight: 960000 }
    })

    // FindOne by height would return the seed (950000); it must be ignored
    // because a real on-chain epoch exists.
    assert.equal((await uut.getEpochAtHeight(960000)).registryTxid, TXID_GENESIS)
    assert.equal((await uut.getCurrentEpoch()).registryTxid, TXID_GENESIS)
  })

  it('should follow parent links across announcements mined at the same height', async () => {
    const parent = announcementTx({
      txid: TXID_GENESIS,
      height: 500,
      validFromHeight: 900000,
      satsPerMb: 2000
    })
    const child = announcementTx({
      txid: TXID_CHILD,
      height: 500,
      validFromHeight: 910000,
      satsPerMb: 3000,
      poolCashAddr: POOL_B,
      prevRegistryTxid: TXID_GENESIS
    })

    // Both entries have the same height; the child is listed first, exactly
    // the order that used to produce a permanent chain gap.
    const { uut } = build({
      history: [
        { tx_hash: TXID_CHILD, height: 500 },
        { tx_hash: TXID_GENESIS, height: 500 }
      ],
      txs: [child, parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 2)
    assert.deepEqual((await uut.list()).map(epoch => epoch.registryTxid), [TXID_GENESIS, TXID_CHILD])
  })

  it('should reject an announcement whose validFromHeight is below its own block height', async () => {
    const backdated = announcementTx({
      txid: TXID_GENESIS,
      height: 900,
      validFromHeight: 899
    })
    const { uut } = build({ history: [{ tx_hash: TXID_GENESIS, height: 900 }], txs: [backdated] })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/validFromHeight.*below its own block height/)))
  })

  it('should not serve a pre-announced future epoch as current', async () => {
    const current = announcementTx({
      txid: TXID_GENESIS,
      height: 100,
      validFromHeight: 900000,
      satsPerMb: 2000
    })
    const future = announcementTx({
      txid: TXID_CHILD,
      height: 200,
      validFromHeight: 1000000,
      satsPerMb: 4000,
      poolCashAddr: POOL_B,
      prevRegistryTxid: TXID_GENESIS
    })

    const { uut } = build({
      history: [{ tx_hash: TXID_GENESIS, height: 100 }, { tx_hash: TXID_CHILD, height: 200 }],
      txs: [current, future],
      walletState: { tipHeight: 950000 }
    })

    await uut.syncFromAuthority()

    assert.equal((await uut.getCurrentEpoch()).registryTxid, TXID_GENESIS)
    assert.equal((await uut.getEpochAtHeight(999999)).registryTxid, TXID_GENESIS)
    assert.equal((await uut.getEpochAtHeight(1000000)).registryTxid, TXID_CHILD)
  })

  it('should fail closed when the chain tip is unknown', async () => {
    const genesis = announcementTx({ txid: TXID_GENESIS, height: 100 })
    const { uut } = build({
      history: [{ tx_hash: TXID_GENESIS, height: 100 }],
      txs: [genesis],
      walletState: { tipError: 'tip unavailable' }
    })

    try {
      await uut.getCurrentEpoch()
      assert.fail('Unexpected code path')
    } catch (err) {
      assert.include(err.message, 'chain tip is unknown')
      assert.equal(err.code, 'POOL_REGISTRY_TIP_UNKNOWN')
    }
  })

  it('should assert a second sync is idempotent', async () => {
    const genesis = announcementTx({ txid: TXID_GENESIS, height: 100 })
    const { uut } = build({
      history: [{ tx_hash: TXID_GENESIS, height: 100 }],
      txs: [genesis]
    })

    const first = await uut.syncFromAuthority()
    const second = await uut.syncFromAuthority()

    assert.equal(first.accepted, 1)
    assert.equal(second.accepted, 0)
    assert.equal((await uut.list()).length, 1)
  })

  it('should unwrap both address-history response shapes', async () => {
    const genesis = announcementTx({ txid: TXID_GENESIS, height: 100 })
    const child = announcementTx({
      txid: TXID_CHILD,
      height: 200,
      validFromHeight: 920000,
      prevRegistryTxid: TXID_GENESIS
    })

    const electrumx = build({
      history: [{ tx_hash: TXID_GENESIS, height: 100 }, { tx_hash: TXID_CHILD, height: 200 }],
      txs: [genesis, child]
    })
    const wrapped = build({
      history: { transactions: [{ tx_hash: TXID_GENESIS, height: 100 }, { tx_hash: TXID_CHILD, height: 200 }] },
      txs: [genesis, child]
    })

    assert.equal((await electrumx.uut.syncFromAuthority()).accepted, 2)
    assert.equal((await wrapped.uut.syncFromAuthority()).accepted, 2)
  })

  it('should throw on an unrecognised history shape instead of marking the sync fresh', async () => {
    const { uut } = build({ history: { nope: true } })

    try {
      await uut.syncFromAuthority()
      assert.fail('Unexpected code path')
    } catch (err) {
      assert.include(err.message, 'unrecognised address-history response shape')
    }
    assert.equal(uut.lastSyncAt, 0)
    assert.isFalse(uut.lastSyncOk)
  })

  it('should fall back to per-txid fetches when one batch rejects', async () => {
    const genesis = announcementTx({ txid: TXID_GENESIS, height: 100 })
    const child = announcementTx({
      txid: TXID_CHILD,
      height: 200,
      validFromHeight: 920000,
      prevRegistryTxid: TXID_GENESIS
    })

    const state = {
      history: [{ tx_hash: TXID_GENESIS, height: 100 }, { tx_hash: TXID_CHILD, height: 200 }],
      txs: [genesis, child, ...parentsFor([genesis, child])],
      batchCalls: 0
    }
    const wallet = {
      async getTransactions () { return state.history.slice() },
      async getTxData (txids) {
        // Fail the first batch, then serve individual txid requests.
        if (txids.length > 1) {
          state.batchCalls++
          throw new Error('batch rejected')
        }
        return state.txs.filter(tx => txids.includes(tx.txid))
      }
    }
    const uut = new PoolRegistry({ config: registryConfig(), Model: new FakeModel(), wallet })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 2)
    assert.equal(state.batchCalls, 1)
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/TX batch fetch failed/)))
  })

  it('should expose sync status and per-epoch isSeed markers', async () => {
    const seedDoc = {
      registryTxid: 'seed',
      poolAddress: POOL_A,
      validFromHeight: 500,
      satsPerMb: 1000,
      prevRegistryTxid: ZERO_TXID,
      height: 500,
      isSeed: true
    }
    const { uut } = build({ docs: [seedDoc] })

    const epochs = await uut.list()
    const status = uut.getStatus()

    assert.isTrue(epochs[0].isSeed)
    assert.equal(status.lastSyncAt, 0)
    assert.isFalse(status.lastSyncOk)
    assert.isNull(status.lastError)
  })
})
