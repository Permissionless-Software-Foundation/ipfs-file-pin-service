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

const ZERO_TXID = '0'.repeat(64)
const CONTROLLER = 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr'
const OTHER_ADDRESS = 'bitcoincash:qqkg30ryje97al52htqwvveha538y7gttywut3cdqv'
const POOL_A = 'bitcoincash:pzypdf3wv89zy75mvjj4aetn63nq8sc3cufmnkzzjq'
const POOL_B = 'bitcoincash:pvg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zch7f55mh'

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
      return state.history.slice()
    },
    async getTxData (txids) {
      return state.txs.filter(tx => txids.includes(tx.txid))
    }
  }
}

function announcementTx ({ txid, height, controller = CONTROLLER, poolCashAddr = POOL_A, validFromHeight = 900000, satsPerMb = 2000, prevRegistryTxid = ZERO_TXID }) {
  const { scriptHex } = encodeAnnouncement({ poolCashAddr, validFromHeight, satsPerMb, prevRegistryTxid })

  return {
    txid,
    height,
    vin: [{ address: controller }],
    vout: [{ scriptPubKey: { hex: scriptHex } }]
  }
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

  function build ({ history = [], txs = [], config = registryConfig(), docs = [] } = {}) {
    const state = { history, txs }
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

  it('should insert the seed only when Mongo is empty and supersede it on first on-chain sync', async () => {
    const config = registryConfig({
      poolRegistrySeed: { address: POOL_A, validFromHeight: 500, satsPerMb: 1000 }
    })
    const state = { history: [], txs: [] }
    const Model = new FakeModel()
    const uut = new PoolRegistry({ config, Model, wallet: makeWallet(state) })

    await uut.syncFromAuthority()
    let epochs = await uut.list()
    assert.equal(epochs.length, 1)
    assert.equal(epochs[0].registryTxid, 'seed')
    assert.equal((await uut.getCurrentEpoch()).registryTxid, 'seed')

    // The first on-chain announcement is authoritative; the seed disappears.
    state.history = [{ tx_hash: TXID_GENESIS, height: 900 }]
    state.txs = [announcementTx({ txid: TXID_GENESIS, height: 900, validFromHeight: 900000 })]

    await uut.syncFromAuthority()
    epochs = await uut.list()
    assert.equal(epochs.length, 1)
    assert.equal(epochs[0].registryTxid, TXID_GENESIS)
  })
})
