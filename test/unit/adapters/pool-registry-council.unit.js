/*
  Unit tests for the PS009 v2 council auth tier (council migration Phase 1 + 2).

  Hermetic: no network, no live Mongo. The wallet is a plain mock and the
  Mongoose model is replaced with the same small in-memory double the interim
  adapter tests use.

  The announcement + Approval Transaction fixtures are built with the PS009 v2
  reference helpers (psf-multisig-approval: buildUpdateTransaction in
  PSP1-fields mode + buildApprovalTransaction) and the council/key/UTXO
  fixtures are imported from that package's own test vectors rather than
  duplicated here.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// Shared PS010 codec (the production decoder is imported, never copied).
import { encodeAnnouncement } from 'psffpp-payments'

// PS009 v2 reference implementation + its test vectors.
import { ps009v2 } from 'psf-multisig-approval'
import {
  POOL_CASH_ADDR as MOCK_POOL_CASH_ADDR,
  REFERENCE_ADDRESS,
  council,
  councilPubKeys,
  councilWifs,
  txDetails
} from 'psf-multisig-approval/test/unit/mocks/ps009v2-mocks.js'
import { outsiderPubkey, outsiderWif } from 'psf-multisig-approval/test/unit/mocks/ps009v2-boundary-mocks.js'

// Local libraries
import PoolRegistry from '../../../src/adapters/pool-registry.js'
import { decodeCashAddress } from '../../../src/use-cases/bch-payment.js'

const ZERO_TXID = '0'.repeat(64)

// Interim controller (P2PKH) and the council (2-of-3 P2SH) fixtures.
const CONTROLLER = 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr'
const COUNCIL = council.address
const COUNCIL_SCRIPT = council.scriptHex
const COUNCIL_REDEEM = council.redeemScript

// A genuine P2SH32 pool deposit address (32-byte hash of 0xc0), accepted by the
// adapter's record validation. (The mock POOL_CASH_ADDR is P2SH20, which the
// adapter rejects, so announcements under test use this one.)
const POOL_A = 'bitcoincash:p0qvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvqc6rzpwlt'
// A 2-of-3 council vector with different keys (from the package's boundary
// vectors): same shape, different hash160, used for mismatch tests.
const OTHER_COUNCIL = 'bitcoincash:prkvp7vrmyyf5t93f8rdm39e8zk05h5w0sa27uxqlr'

const TXID_INTERIM = '11'.repeat(32)
const TXID_COUNCIL = '22'.repeat(32)
const TXID_NOISE = '99'.repeat(32)

// In-memory Mongoose model double: the same surface the adapter uses
// (find().sort(), findOne().sort(), findOneAndUpdate(), deleteMany()).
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

// Per-address history wallet double. `state.histories` maps address ->
// history entries; `state.txs` holds tx-details objects by txid.
function makeWallet (state) {
  return {
    async getTransactions (address) {
      if (state.historyError) throw new Error(state.historyError)
      const list = state.histories[address] || []
      return Array.isArray(list) ? list.slice() : list
    },
    async getTxData (txids) {
      if (state.txDataCalls) state.txDataCalls.push(txids.slice())
      if (state.txDataError) throw new Error(state.txDataError)
      return state.txs.filter(tx => txids.includes(tx.txid))
    },
    bchjs: {
      Blockchain: {
        async getBlockCount () {
          return state.tipHeight === undefined ? 1000000 : state.tipHeight
        },
        async getBlockHeader (blockhash) {
          const height = state.blockHeaders && state.blockHeaders[blockhash]
          if (height === undefined) throw new Error(`block header not found: ${blockhash}`)
          return { hash: blockhash, height }
        }
      }
    }
  }
}

function historyEntry (txid, height) {
  return { tx_hash: txid, height }
}

function p2pkhScript (address) {
  return `76a914${decodeCashAddress(address).hash}88ac`
}

// Parent TX of an output locked by a script. `value` is in BCH, as bch-api
// reports it, so the adapter's satoshi conversion is exercised too.
function fundingParentTx ({ txid, scriptHex, satoshis = 100000 }) {
  return {
    txid,
    vin: [{ txid: ZERO_TXID, vout: 0 }],
    vout: [{
      n: 0,
      value: satoshis / 1e8,
      satoshis,
      scriptPubKey: { hex: scriptHex }
    }]
  }
}

// A council-signed PSP1 announcement (PS009 v2 buildUpdateTransaction in
// PSP1-fields mode) spending a council-locked UTXO. Returns the tx details the
// adapter reads plus the parent TX of its first input.
function councilAnnouncement ({
  fundingTxid,
  height,
  poolCashAddr = POOL_A,
  validFromHeight = 920000,
  satsPerMb = 2000,
  prevRegistryTxid = ZERO_TXID,
  signers = [0, 1]
} = {}) {
  const built = ps009v2.buildUpdateTransaction({
    poolCashAddr,
    validFromHeight,
    satsPerMb,
    prevRegistryTxid,
    inputs: [{
      txid: fundingTxid,
      vout: 0,
      satoshis: 100000,
      script: COUNCIL_SCRIPT,
      address: COUNCIL
    }],
    council,
    privKeys: signers.map(index => councilWifs[index])
  })

  const details = txDetails(built, {
    height,
    prevTxid: fundingTxid,
    prevAddress: COUNCIL,
    prevSatoshis: 100000
  })

  const parent = fundingParentTx({ txid: fundingTxid, scriptHex: COUNCIL_SCRIPT, satoshis: 100000 })

  return { built, details, parent }
}

// A council Approval Transaction for `announcementTxid` (PS009 v2
// buildApprovalTransaction), spending a council-locked UTXO.
function councilApproval ({
  announcementTxid,
  fundingTxid,
  height,
  signers = [0, 1],
  councilOverride = null,
  privKeys = null,
  changeAddress = null
} = {}) {
  const useCouncil = councilOverride || council
  const built = ps009v2.buildApprovalTransaction({
    utxid: announcementTxid,
    utxos: [{
      txid: fundingTxid,
      vout: 0,
      satoshis: 200000,
      script: useCouncil.scriptHex,
      address: useCouncil.address
    }],
    council: useCouncil,
    privKeys: privKeys || signers.map(index => councilWifs[index]),
    referenceAddress: REFERENCE_ADDRESS,
    changeAddress: changeAddress || undefined
  })

  const details = txDetails(built, {
    height,
    prevTxid: fundingTxid,
    prevAddress: useCouncil.address,
    prevSatoshis: 200000
  })

  const parent = fundingParentTx({ txid: fundingTxid, scriptHex: useCouncil.scriptHex, satoshis: 200000 })

  return { built, details, parent }
}

// Interim (controller P2PKH) announcement, in the shape the interim tests use.
function interimAnnouncement ({
  txid,
  height,
  parentTxid,
  poolCashAddr = POOL_A,
  validFromHeight = 900000,
  satsPerMb = 2000,
  prevRegistryTxid = ZERO_TXID
} = {}) {
  const { scriptHex } = encodeAnnouncement({ poolCashAddr, validFromHeight, satsPerMb, prevRegistryTxid })

  const details = {
    txid,
    height,
    vin: [{ txid: parentTxid, vout: 0, address: CONTROLLER }],
    vout: [{ scriptPubKey: { hex: scriptHex } }]
  }

  const parent = fundingParentTx({ txid: parentTxid, scriptHex: p2pkhScript(CONTROLLER), satoshis: 100000 })

  return { details, parent }
}

// A plain OP_RETURN TX that is neither a PSP1 record nor an APPROVAL record:
// used as council-history noise for the bounded-scan test.
function noiseTx (txid, height) {
  return {
    txid,
    height,
    vin: [{ txid: '77'.repeat(32), vout: 0 }],
    vout: [{ scriptPubKey: { hex: '6a04deadbeef' } }]
  }
}

function councilConfig (overrides = {}) {
  return {
    poolRegistryController: null,
    poolRegistryCouncilAddress: COUNCIL,
    poolRegistryCouncilRedeemScript: COUNCIL_REDEEM,
    poolRegistryAuthTier: 'council',
    poolRegistrySyncMs: 300000,
    poolRegistryHistoryFrom: 0,
    poolRegistrySeed: null,
    ...overrides
  }
}

describe('#pool-registry-council-auth', () => {
  let sandbox
  let errorStub
  let logStub
  let savedEnv
  let tmpDir

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    errorStub = sandbox.stub(console, 'error')
    logStub = sandbox.stub(console, 'log')

    // readAuthTier() falls back to process.env.POOL_REGISTRY_AUTH_TIER, so keep
    // the surrounding environment out of these tests.
    savedEnv = {
      POOL_REGISTRY_AUTH_TIER: process.env.POOL_REGISTRY_AUTH_TIER
    }
    delete process.env.POOL_REGISTRY_AUTH_TIER

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-registry-tier-'))
  })

  afterEach(() => {
    sandbox.restore()
    if (savedEnv.POOL_REGISTRY_AUTH_TIER === undefined) delete process.env.POOL_REGISTRY_AUTH_TIER
    else process.env.POOL_REGISTRY_AUTH_TIER = savedEnv.POOL_REGISTRY_AUTH_TIER

    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function build ({ config = councilConfig(), docs = [], histories = {}, txs = [], walletState = {} } = {}) {
    const state = { histories, txs, ...walletState }
    const Model = new FakeModel(docs)
    const uut = new PoolRegistry({ config, Model, wallet: makeWallet(state) })
    return { uut, Model, state }
  }

  // Per-TX fetches (the one-txid getTxData calls). The initial candidate batch
  // (one call for all history entries) is excluded, so this isolates the
  // Approval Transaction scan's own lookups (and parent-TX fetches).
  function perTxFetches (state) {
    return (state.txDataCalls || []).filter(call => call.length === 1).map(call => call[0])
  }

  it('asserts the fixtures describe a 2-of-3 council on the mainnet P2SH script', () => {
    assert.equal(council.requiredSignatures, 2)
    assert.equal(council.redeemScript.slice(0, 2), '52')
    assert.equal(council.redeemScript.slice(-2), 'ae')
    assert.match(COUNCIL_SCRIPT, /^a914[0-9a-f]{40}87$/)
    assert.equal(COUNCIL, 'bitcoincash:pze4t4mxj0k66hxnn664p3m4ak9hmhdlmgw787kmw9')
    // The mock POOL_CASH_ADDR is P2SH20, which the adapter rejects; this test
    // file uses POOL_A (P2SH32) instead.
    assert.notEqual(MOCK_POOL_CASH_ADDR, POOL_A)
  })

  // ---------------------------------------------------------------- council

  it('should accept a council announcement with a valid 2-of-3 Approval Transaction', async () => {
    const announcement = councilAnnouncement({ fundingTxid: 'a1'.repeat(32), height: 100 })
    // The approving AT is mined after the announcement it approves.
    const approval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'b1'.repeat(32),
      height: 120
    })

    const { uut } = build({
      config: councilConfig(),
      histories: {
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 100),
          historyEntry(approval.built.txid, 120)
        ]
      },
      txs: [announcement.details, approval.details, announcement.parent, approval.parent],
      walletState: { txDataCalls: [] }
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 1)
    assert.equal(result.tier, 'council')
    assert.deepEqual(result.acceptedByTier, { interim: 0, council: 1 })
    assert.deepEqual(result.skippedByTier, { interim: 0, council: 0 })

    const epochs = await uut.list()
    assert.equal(epochs.length, 1)
    assert.equal(epochs[0].registryTxid, announcement.built.txid)
    // The tier marker travels with the accepted record.
    assert.equal(epochs[0].authTier, 'council')
    assert.equal(epochs[0].controllerAddress, null)
    assert.equal(epochs[0].approvalTxid, approval.built.txid)
    assert.equal(uut.getStatus().authTier, 'council')
    assert.deepEqual(uut.getStatus().acceptedByTier, { interim: 0, council: 1 })

    // The sync-log acceptance marker names the tier that accepted.
    assert.isTrue(logStub.calledWithMatch(sinon.match(new RegExp(`accepted PSP1 announcement ${announcement.built.txid}.*authorisation tier: council`))))
  })

  it('should accept an Approval Transaction mined in the same block as the announcement', async () => {
    const announcement = councilAnnouncement({ fundingTxid: 'a2'.repeat(32), height: 100 })
    const approval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'b2'.repeat(32),
      height: 100
    })

    const { uut } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 100),
          historyEntry(approval.built.txid, 100)
        ]
      },
      txs: [announcement.details, approval.details, announcement.parent, approval.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 1)
    assert.equal(result.acceptedByTier.council, 1)
  })

  it('should refuse a council announcement with no Approval Transaction', async () => {
    const announcement = councilAnnouncement({ fundingTxid: 'a3'.repeat(32), height: 100 })

    const { uut } = build({
      histories: { [COUNCIL]: [historyEntry(announcement.built.txid, 100)] },
      txs: [announcement.details, announcement.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(result.acceptedByTier, { interim: 0, council: 0 })
    assert.equal(result.skippedByTier.council, 1)
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/no APPROVAL transaction in the council address history references this announcement/)))
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/not authorised by the council address/)))
  })

  it('should refuse an Approval Transaction that references a different Update Transaction (wrong utxid)', async () => {
    const announcement = councilAnnouncement({ fundingTxid: 'a4'.repeat(32), height: 100 })
    const approval = councilApproval({
      announcementTxid: 'fe'.repeat(32), // some other TX, not this announcement
      fundingTxid: 'b4'.repeat(32),
      height: 120
    })

    const { uut } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 100),
          historyEntry(approval.built.txid, 120)
        ]
      },
      txs: [announcement.details, approval.details, announcement.parent, approval.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/references a different Update Transaction/)))
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/no valid PS009 v2 Approval Transaction/)))
  })

  it('should refuse a 1-of-3 Approval Transaction (insufficient signatures)', async () => {
    const announcement = councilAnnouncement({ fundingTxid: 'a5'.repeat(32), height: 100 })
    const approval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'b5'.repeat(32),
      height: 120,
      signers: [0] // only one council signature on a 2-of-3 council
    })
    assert.equal(approval.built.signatures, 1)

    const { uut } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 100),
          historyEntry(approval.built.txid, 120)
        ]
      },
      txs: [announcement.details, approval.details, announcement.parent, approval.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/candidate Approval Transaction .* failed script verification/)))
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/no valid PS009 v2 Approval Transaction/)))
  })

  it('should refuse an Approval Transaction signed by a non-council key', async () => {
    const announcement = councilAnnouncement({ fundingTxid: 'a6'.repeat(32), height: 100 })
    // A different 2-of-3 multisig that includes an outsider key. Its change
    // output pays the real council address, so the TX does land in the council
    // address history - but its first input does not spend the pinned council
    // P2SH script, and the outsider signature cannot satisfy the council script.
    const outsiderCouncil = ps009v2.deriveCouncilAddress({
      pubkeys: [councilPubKeys[0], councilPubKeys[1], outsiderPubkey],
      requiredSignatures: 2
    })
    assert.notEqual(outsiderCouncil.scriptHex, COUNCIL_SCRIPT)

    const approval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'b6'.repeat(32),
      height: 120,
      councilOverride: outsiderCouncil,
      privKeys: [councilWifs[0], outsiderWif],
      changeAddress: COUNCIL
    })

    const { uut } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 100),
          historyEntry(approval.built.txid, 120)
        ]
      },
      txs: [announcement.details, approval.details, announcement.parent, approval.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/does not spend the council P2SH script/)))
  })

  it('should refuse a council announcement whose Approval Transaction has no raw hex to verify', async () => {
    const announcement = councilAnnouncement({ fundingTxid: 'a7'.repeat(32), height: 100 })
    const approval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'b7'.repeat(32),
      height: 120
    })
    // Fail closed: without the raw tx hex the signatures cannot be verified.
    delete approval.details.hex

    const { uut } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 100),
          historyEntry(approval.built.txid, 120)
        ]
      },
      txs: [announcement.details, approval.details, announcement.parent, approval.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/raw transaction hex is missing/)))
  })

  it('should refuse a council announcement whose first input does not spend the council P2SH script', async () => {
    // The announcement is signed by the interim controller (P2PKH first input)
    // but a perfectly valid council Approval Transaction exists for it. At
    // tier=council the first-vin council rule still fails closed.
    const announcement = interimAnnouncement({
      txid: TXID_COUNCIL,
      height: 100,
      parentTxid: 'aa'.repeat(32)
    })
    const approval = councilApproval({
      announcementTxid: TXID_COUNCIL,
      fundingTxid: 'b8'.repeat(32),
      height: 120
    })

    const { uut } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(TXID_COUNCIL, 100),
          historyEntry(approval.built.txid, 120)
        ]
      },
      txs: [announcement.details, approval.details, announcement.parent, approval.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/not authorised by the council address/)))
  })

  it('should refuse a council announcement whose parent TX cannot be fetched (fail closed)', async () => {
    const announcement = councilAnnouncement({ fundingTxid: 'a9'.repeat(32), height: 100 })
    const approval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'b9'.repeat(32),
      height: 120
    })

    const { uut } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 100),
          historyEntry(approval.built.txid, 120)
        ]
      },
      // The announcement's funding parent is deliberately omitted.
      txs: [announcement.details, approval.details, approval.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/parent TX .* could not be fetched/)))
  })

  it('should refuse a council announcement when the Approval Transaction parent TX is missing', async () => {
    const announcement = councilAnnouncement({ fundingTxid: 'aa'.repeat(32), height: 100 })
    const approval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'ba'.repeat(32),
      height: 120
    })

    const { uut } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 100),
          historyEntry(approval.built.txid, 120)
        ]
      },
      // The AT's funding parent is omitted.
      txs: [announcement.details, approval.details, announcement.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/the parent TX .* for its first input could not be fetched/)))
  })

  // ----------------------------------------------------------- bounded scan

  it('should bound the Approval Transaction scan at the announcement height', async () => {
    const announcement = councilAnnouncement({ fundingTxid: 'ac'.repeat(32), height: 200 })
    // A matching AT that PRE-DATES the announcement, plus a decoy below the
    // bound. Neither may be consulted: an approving AT cannot precede the
    // announcement it approves.
    const earlyApproval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'bc'.repeat(32),
      height: 100
    })
    const decoy = noiseTx(TXID_NOISE, 50)
    // History noise ABOVE the bound: the scan does walk down from the tip, and
    // stops at the announcement's own height (200).
    const upperNoiseTxid = '98'.repeat(32)
    const upperNoise = noiseTx(upperNoiseTxid, 250)

    const { uut, state } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(decoy.txid, 50),
          historyEntry(earlyApproval.built.txid, 100),
          historyEntry(announcement.built.txid, 200),
          historyEntry(upperNoiseTxid, 250)
        ]
      },
      txs: [
        announcement.details,
        announcement.parent,
        earlyApproval.details,
        earlyApproval.parent,
        decoy,
        upperNoise
      ],
      walletState: { txDataCalls: [] }
    })

    const result = await uut.syncFromAuthority()

    // The pre-dating AT is not evidence: the announcement is refused.
    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])

    // Isolate the AT scan itself (the sync pass first batches every history
    // entry as a candidate announcement, which would mask the bound): a fresh
    // per-pass cache makes the scan fetch what it actually consults.
    state.txDataCalls = []
    const decided = await uut._isAuthorisedCouncil(announcement.details, new Map(), {
      txid: announcement.built.txid,
      height: 200,
      caches: { approvals: new Map(), txDetails: new Map(), councilHistory: null }
    })

    assert.isFalse(decided)

    const fetched = perTxFetches(state)
    // The scan walked the history above the bound...
    assert.include(fetched, upperNoiseTxid)
    // ...and never looked below the announcement's own height.
    assert.notInclude(fetched, earlyApproval.built.txid)
    assert.notInclude(fetched, decoy.txid)
  })

  it('should accept the same AT once the announcement height is below the AT height', async () => {
    // Mirror of the bounded-scan fixture with the announcement at height 90
    // (below the AT at 100): the bound now includes the AT, and it verifies.
    const announcement = councilAnnouncement({ fundingTxid: 'ad'.repeat(32), height: 90 })
    const approval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'bd'.repeat(32),
      height: 100
    })

    const { uut } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 90),
          historyEntry(approval.built.txid, 100)
        ]
      },
      txs: [announcement.details, approval.details, announcement.parent, approval.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 1)
    assert.equal(result.acceptedByTier.council, 1)
  })

  it('should cache the Approval Transaction lookup per announcement for the sync pass', async () => {
    const announcement = councilAnnouncement({ fundingTxid: 'ae'.repeat(32), height: 100 })
    const approval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'be'.repeat(32),
      height: 120
    })

    const { uut, state } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 100),
          historyEntry(approval.built.txid, 120)
        ]
      },
      txs: [announcement.details, approval.details, announcement.parent, approval.parent],
      walletState: { txDataCalls: [] }
    })

    const parentCache = new Map()
    const caches = { approvals: new Map(), txDetails: new Map(), councilHistory: null }
    const context = { txid: announcement.built.txid, height: 100, caches }

    const first = await uut._isAuthorisedCouncil(announcement.details, parentCache, context)
    const second = await uut._isAuthorisedCouncil(announcement.details, parentCache, context)

    assert.isTrue(first)
    assert.isTrue(second)
    // One lookup for the AT's tx details across both decisions.
    const atFetches = perTxFetches(state).filter(txid => txid === approval.built.txid)
    assert.equal(atFetches.length, 1)
  })

  // ------------------------------------------------------------ chain rules

  it('should still apply the parent-link chain rule to council-authorised announcements (fork)', async () => {
    const genesis = councilAnnouncement({ fundingTxid: 'c1'.repeat(32), height: 100, validFromHeight: 900000 })
    const child = councilAnnouncement({
      fundingTxid: 'c2'.repeat(32),
      height: 200,
      validFromHeight: 920000,
      prevRegistryTxid: genesis.built.txid
    })
    const fork = councilAnnouncement({
      fundingTxid: 'c3'.repeat(32),
      height: 201,
      validFromHeight: 930000,
      prevRegistryTxid: genesis.built.txid
    })

    const approvals = [
      councilApproval({ announcementTxid: genesis.built.txid, fundingTxid: 'd1'.repeat(32), height: 110 }),
      councilApproval({ announcementTxid: child.built.txid, fundingTxid: 'd2'.repeat(32), height: 210 }),
      councilApproval({ announcementTxid: fork.built.txid, fundingTxid: 'd3'.repeat(32), height: 211 })
    ]

    const { uut } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(genesis.built.txid, 100),
          historyEntry(approvals[0].built.txid, 110),
          historyEntry(child.built.txid, 200),
          historyEntry(fork.built.txid, 201),
          historyEntry(approvals[1].built.txid, 210),
          historyEntry(approvals[2].built.txid, 211)
        ]
      },
      txs: [
        genesis.details, genesis.parent, approvals[0].details, approvals[0].parent,
        child.details, child.parent, approvals[1].details, approvals[1].parent,
        fork.details, fork.parent, approvals[2].details, approvals[2].parent
      ]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 2)
    assert.deepEqual(result.acceptedByTier, { interim: 0, council: 2 })
    assert.deepEqual((await uut.list()).map(epoch => epoch.registryTxid), [genesis.built.txid, child.built.txid])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/forked tip/)))
  })

  it('should reject a council announcement with an unknown parent (chain gap)', async () => {
    const orphan = councilAnnouncement({
      fundingTxid: 'c4'.repeat(32),
      height: 200,
      validFromHeight: 920000,
      prevRegistryTxid: '44'.repeat(32)
    })
    const approval = councilApproval({
      announcementTxid: orphan.built.txid,
      fundingTxid: 'd4'.repeat(32),
      height: 210
    })

    const { uut } = build({
      histories: {
        [COUNCIL]: [
          historyEntry(orphan.built.txid, 200),
          historyEntry(approval.built.txid, 210)
        ]
      },
      txs: [orphan.details, orphan.parent, approval.details, approval.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/chain gap or unknown parent/)))
  })

  // ------------------------------------------------------------------- both

  it('should accept via either rule under tier=both and record which rule accepted', async () => {
    const config = councilConfig({
      poolRegistryController: CONTROLLER,
      poolRegistryAuthTier: 'both'
    })

    // Interim announcement (first input spends the controller) ...
    const interim = interimAnnouncement({ txid: TXID_INTERIM, height: 100, parentTxid: 'e1'.repeat(32), validFromHeight: 900000 })
    // ... then a council announcement chained onto it (first input spends the
    // council, AT approves it).
    const announcement = councilAnnouncement({
      fundingTxid: 'a1'.repeat(32),
      height: 110,
      validFromHeight: 920000,
      prevRegistryTxid: TXID_INTERIM
    })
    const approval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'b1'.repeat(32),
      height: 130
    })

    const { uut } = build({
      config,
      histories: {
        [CONTROLLER]: [historyEntry(TXID_INTERIM, 100)],
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 110),
          historyEntry(approval.built.txid, 130)
        ]
      },
      txs: [
        interim.details, interim.parent,
        announcement.details, announcement.parent, approval.details, approval.parent
      ]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 2)
    assert.equal(result.tier, 'both')
    assert.deepEqual(result.acceptedByTier, { interim: 1, council: 1 })
    assert.deepEqual(result.skippedByTier, { interim: 0, council: 0 })

    const epochs = await uut.list()
    assert.deepEqual(epochs.map(epoch => [epoch.registryTxid, epoch.authTier]), [
      [TXID_INTERIM, 'interim'],
      [announcement.built.txid, 'council']
    ])
    assert.isTrue(logStub.calledWithMatch(sinon.match(new RegExp(`${TXID_INTERIM}.*authorisation tier: interim`))))
    assert.isTrue(logStub.calledWithMatch(sinon.match(new RegExp(`${announcement.built.txid}.*authorisation tier: council`))))
  })

  it('should refuse an announcement under tier=both when neither rule accepts it', async () => {
    const config = councilConfig({
      poolRegistryController: CONTROLLER,
      poolRegistryAuthTier: 'both'
    })
    // A council announcement with no Approval Transaction and no controller
    // signature: fails both rules.
    const announcement = councilAnnouncement({ fundingTxid: 'a2'.repeat(32), height: 110 })

    const { uut } = build({
      config,
      histories: { [COUNCIL]: [historyEntry(announcement.built.txid, 110)] },
      txs: [announcement.details, announcement.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    // Both rules were evaluated and refused, so both per-tier skipped counters
    // move; the failure line names both rules.
    assert.deepEqual(result.skippedByTier, { interim: 1, council: 1 })
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/not the configured controller .* and no valid council approval was found/)))
  })

  // ------------------------------------------------------------- tier gates

  it('should keep interim behavior when the council env is also present (tier=interim default)', async () => {
    const config = councilConfig({
      poolRegistryController: CONTROLLER,
      poolRegistryAuthTier: 'interim'
    })
    const interim = interimAnnouncement({ txid: TXID_INTERIM, height: 100, parentTxid: 'e2'.repeat(32) })
    const councilOne = councilAnnouncement({ fundingTxid: 'a3'.repeat(32), height: 110, validFromHeight: 920000 })
    const approval = councilApproval({
      announcementTxid: councilOne.built.txid,
      fundingTxid: 'b3'.repeat(32),
      height: 130
    })

    const { uut } = build({
      config,
      histories: {
        [CONTROLLER]: [historyEntry(TXID_INTERIM, 100)],
        [COUNCIL]: [
          historyEntry(councilOne.built.txid, 110),
          historyEntry(approval.built.txid, 130)
        ]
      },
      txs: [
        interim.details, interim.parent,
        councilOne.details, councilOne.parent, approval.details, approval.parent
      ]
    })

    const result = await uut.syncFromAuthority()

    // Only the interim announcement is accepted: the council history is not
    // even scanned at tier=interim.
    assert.equal(result.accepted, 1)
    assert.deepEqual(result.acceptedByTier, { interim: 1, council: 0 })
    assert.deepEqual((await uut.list()).map(epoch => epoch.registryTxid), [TXID_INTERIM])
    assert.equal((await uut.list())[0].authTier, 'interim')
  })

  it('should accept nothing at tier=interim with only the council env pair configured', async () => {
    const config = councilConfig({ poolRegistryAuthTier: 'interim' })
    const announcement = councilAnnouncement({ fundingTxid: 'a4'.repeat(32), height: 110 })
    const approval = councilApproval({
      announcementTxid: announcement.built.txid,
      fundingTxid: 'b4'.repeat(32),
      height: 130
    })

    const { uut } = build({
      config,
      histories: {
        [COUNCIL]: [
          historyEntry(announcement.built.txid, 110),
          historyEntry(approval.built.txid, 130)
        ]
      },
      txs: [announcement.details, announcement.parent, approval.details, approval.parent]
    })

    // Council envs alone DO enable the adapter (council migration Phase 1)...
    assert.isTrue(uut.enabled)

    // ...but at tier=interim there is no interim authority to accept anything.
    const result = await uut.syncFromAuthority()
    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/auth tier "interim" has no configured authority address/)))
  })

  it('should accept nothing at tier=council with only the controller env configured', async () => {
    const config = councilConfig({
      poolRegistryController: CONTROLLER,
      poolRegistryCouncilAddress: null,
      poolRegistryCouncilRedeemScript: null,
      poolRegistryAuthTier: 'council'
    })
    const interim = interimAnnouncement({ txid: TXID_INTERIM, height: 100, parentTxid: 'e3'.repeat(32) })

    const { uut } = build({
      config,
      histories: { [CONTROLLER]: [historyEntry(TXID_INTERIM, 100)] },
      txs: [interim.details, interim.parent]
    })

    const result = await uut.syncFromAuthority()

    assert.equal(result.accepted, 0)
    assert.deepEqual(await uut.list(), [])
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/auth tier "council" has no configured authority address/)))
  })

  // ------------------------------------------------------------- tier file

  it('should re-read the auth tier file per decision so a rollback needs no restart', async () => {
    const tierFile = path.join(tmpDir, 'auth-tier')
    fs.writeFileSync(tierFile, 'council\n')

    const config = councilConfig({
      poolRegistryController: CONTROLLER,
      poolRegistryAuthTier: 'council',
      poolRegistryAuthTierFile: tierFile
    })

    const { uut } = build({ config })

    assert.equal(uut.readAuthTier(), 'council')

    // Flip the file: the next decision (after the 1s cache window) sees it.
    fs.writeFileSync(tierFile, 'interim\n')
    // Within the cache window the cached value is still returned.
    assert.equal(uut.readAuthTier(), 'council')
    uut._tierCache = null
    assert.equal(uut.readAuthTier(), 'interim')

    // An unknown value in the file is logged and ignored: the fallback is the
    // start-pinned tier, never a wider authority.
    fs.writeFileSync(tierFile, 'banana\n')
    uut._tierCache = null
    assert.equal(uut.readAuthTier(), 'council')
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/unknown auth tier "banana"/)))

    // A missing file falls back to the start-pinned tier (ENOENT is silent).
    fs.unlinkSync(tierFile)
    uut._tierCache = null
    assert.equal(uut.readAuthTier(), 'council')
  })

  it('should honour a restartless tier flip between sync passes', async () => {
    const tierFile = path.join(tmpDir, 'auth-tier-flip')
    fs.writeFileSync(tierFile, 'council\n')

    const config = councilConfig({
      poolRegistryController: CONTROLLER,
      poolRegistryAuthTier: 'council',
      poolRegistryAuthTierFile: tierFile
    })

    const first = councilAnnouncement({
      fundingTxid: 'a5'.repeat(32),
      height: 110,
      validFromHeight: 920000,
      poolCashAddr: POOL_A
    })
    const firstApproval = councilApproval({
      announcementTxid: first.built.txid,
      fundingTxid: 'b5'.repeat(32),
      height: 130
    })

    const histories = {
      [COUNCIL]: [
        historyEntry(first.built.txid, 110),
        historyEntry(firstApproval.built.txid, 130)
      ]
    }
    const txs = [first.details, first.parent, firstApproval.details, firstApproval.parent]

    const { uut, state } = build({ config, histories, txs })

    let result = await uut.syncFromAuthority()
    assert.equal(result.accepted, 1)
    assert.equal(result.acceptedByTier.council, 1)

    // Operator rolls back to interim by editing the file only.
    fs.writeFileSync(tierFile, 'interim\n')
    uut._tierCache = null
    uut.lastSyncAt = 0

    // A second council announcement arrives: at tier=interim it must be refused.
    const second = councilAnnouncement({
      fundingTxid: 'a6'.repeat(32),
      height: 210,
      validFromHeight: 940000,
      prevRegistryTxid: first.built.txid
    })
    const secondApproval = councilApproval({
      announcementTxid: second.built.txid,
      fundingTxid: 'b6'.repeat(32),
      height: 230
    })
    state.histories[COUNCIL] = [
      ...histories[COUNCIL],
      historyEntry(second.built.txid, 210),
      historyEntry(secondApproval.built.txid, 230)
    ]
    state.txs.push(second.details, second.parent, secondApproval.details, secondApproval.parent)

    result = await uut.syncFromAuthority()
    assert.equal(result.tier, 'interim')
    assert.equal(result.accepted, 0)
    assert.equal(result.acceptedByTier.council, 0)
    assert.deepEqual((await uut.list()).map(epoch => epoch.registryTxid), [first.built.txid])
  })

  it('should fall back to process.env.POOL_REGISTRY_AUTH_TIER when no tier file is set', async () => {
    const { uut } = build({ config: councilConfig({ poolRegistryAuthTier: 'council' }) })

    process.env.POOL_REGISTRY_AUTH_TIER = 'both'
    assert.equal(uut.readAuthTier(), 'both')

    // Unknown env value: logged, start-pinned tier used (never a wider tier).
    uut._tierCache = null
    process.env.POOL_REGISTRY_AUTH_TIER = 'yolo'
    assert.equal(uut.readAuthTier(), 'council')
    assert.isTrue(errorStub.calledWithMatch(sinon.match(/unknown auth tier "yolo"/)))
  })

  // ---------------------------------------------------- Phase 1 config guard

  it('should refuse a council address without the pinned redeem script', () => {
    assert.throws(
      () => build({ config: councilConfig({ poolRegistryCouncilRedeemScript: null }) }),
      /POOL_REGISTRY_COUNCIL_ADDRESS and POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT must be set together/
    )
    assert.throws(
      () => build({ config: councilConfig({ poolRegistryCouncilAddress: null }) }),
      /POOL_REGISTRY_COUNCIL_ADDRESS and POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT must be set together/
    )
  })

  it('should refuse a council address whose payload is not the hash160 of the pinned redeem script', () => {
    assert.throws(
      () => build({ config: councilConfig({ poolRegistryCouncilAddress: OTHER_COUNCIL }) }),
      /is not the hash160 of POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT/
    )
  })

  it('should refuse a council address that is not a mainnet P2SH20 address', () => {
    // The controller is P2PKH (type 0), so it cannot be a council address.
    assert.throws(
      () => build({ config: councilConfig({ poolRegistryCouncilAddress: CONTROLLER }) }),
      /must be a mainnet P2SH20/
    )
  })

  it('should refuse a council redeem script that is not a 2-of-3 multisig script', () => {
    const notMultisig = `76a914${decodeCashAddress(CONTROLLER).hash}88ac`
    assert.throws(
      () => build({ config: councilConfig({ poolRegistryCouncilRedeemScript: notMultisig }) }),
      /must be a 2-of-3 multisig redeem script/
    )

    const uppercase = COUNCIL_REDEEM.toUpperCase()
    assert.throws(
      () => build({ config: councilConfig({ poolRegistryCouncilRedeemScript: uppercase }) }),
      /must be a lowercase hex string/
    )
  })

  it('should refuse an unknown auth tier at construction', () => {
    assert.throws(
      () => build({ config: councilConfig({ poolRegistryAuthTier: 'yolo' }) }),
      /POOL_REGISTRY_AUTH_TIER must be one of/
    )
  })

  it('should stay disabled only when both env sets are absent', async () => {
    const { uut } = build({
      config: councilConfig({
        poolRegistryController: null,
        poolRegistryCouncilAddress: null,
        poolRegistryCouncilRedeemScript: null
      })
    })

    assert.isFalse(uut.enabled)
    const result = await uut.syncFromAuthority()
    assert.isFalse(result.enabled)
  })
})
