/*
  Unit tests for the optional Lighthouse mirror in the IPFS use case library.

  The HTTP layer is mocked (uut.fetch) so these tests never touch the network.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Local libraries
import IpfsUseCases from '../../../src/use-cases/ipfs.js'
import adapters from '../mocks/adapters/index.js'
import config from '../../../config/index.js'

const CID = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'
const PIN_URL = 'https://api.lighthouse.storage/api/lighthouse/pin'
const UPLOAD_URL = 'https://upload.lighthouse.storage/api/v0/add'

// Minimal stand-in for a fetch Response.
function fakeResponse ({ ok = true, status = 200, json = {}, text = '' } = {}) {
  return {
    ok,
    status,
    json: async () => json,
    text: async () => text
  }
}

describe('#lighthouse-mirror', () => {
  let uut
  let sandbox
  let origApiKey

  beforeEach(() => {
    sandbox = sinon.createSandbox()

    uut = new IpfsUseCases({ adapters })

    // Keep the shared config object from leaking a key between tests.
    origApiKey = config.lighthouseApiKey

    // The one-shot retry delay is not what these tests are about.
    sandbox.stub(uut, '_sleep').resolves()
  })

  afterEach(() => {
    sandbox.restore()
    config.lighthouseApiKey = origApiKey
  })

  describe('#_mirrorToLighthouse', () => {
    it('should do nothing when no API key is configured', async () => {
      config.lighthouseApiKey = ''
      const fetchStub = sandbox.stub(uut, 'fetch')
      let saveCount = 0

      const result = await uut._mirrorToLighthouse(CID, 1000, {
        save: async () => { saveCount++ }
      })

      assert.isNull(result)
      assert.equal(fetchStub.callCount, 0)
      // Nothing to record when the feature is disabled.
      assert.equal(saveCount, 0)
    })

    it('should mark the pin as pinned when Lighthouse pins the CID', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch').resolves(
        fakeResponse({ json: { Name: CID, Hash: CID, Size: '1000' } })
      )

      const pinData = { cid: CID, filename: 'test.png', save: async () => { } }
      const saveSpy = sandbox.spy(pinData, 'save')

      const result = await uut._mirrorToLighthouse(CID, 1000, pinData)

      assert.deepEqual(result, { status: 'pinned', lighthouseCid: CID })
      assert.equal(fetchStub.callCount, 1)

      const [url, options] = fetchStub.firstCall.args
      assert.equal(url, PIN_URL)
      assert.equal(options.method, 'POST')
      assert.equal(options.headers.Authorization, 'Bearer fake-key')
      assert.equal(options.headers['Content-Type'], 'application/json')
      assert.deepEqual(JSON.parse(options.body), { cid: CID, fileName: 'test.png' })

      // The status is recorded on the model, best-effort.
      assert.equal(pinData.lighthouseStatus, 'pinned')
      assert.equal(pinData.lighthouseCid, CID)
      assert.equal(saveSpy.callCount, 1)
    })

    it('should fall back to uploading bytes when PIN-CID is rejected', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(
        fakeResponse({ ok: false, status: 400, text: '{"error":"invalid cid"}' })
      )
      fetchStub.onCall(1).resolves(
        fakeResponse({ json: { Name: CID, Hash: CID, Size: '2' } })
      )

      const pinData = { cid: CID, filename: 'test.png', save: async () => { } }
      const result = await uut._mirrorToLighthouse(CID, 1000, pinData)

      assert.deepEqual(result, { status: 'uploaded', lighthouseCid: CID })
      assert.equal(fetchStub.callCount, 2)
      assert.equal(pinData.lighthouseStatus, 'uploaded')

      const [url, options] = fetchStub.secondCall.args
      assert.equal(url, UPLOAD_URL)
      assert.equal(options.method, 'POST')
      assert.equal(options.headers.Authorization, 'Bearer fake-key')
      // Plain fetch + FormData, no new runtime dependency.
      assert.instanceOf(options.body, globalThis.FormData)
      assert.instanceOf(options.body.get('file'), globalThis.Blob)
    })

    it('should report an error but not throw when both stages fail', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch').resolves(
        fakeResponse({ ok: false, status: 400, text: 'nope' })
      )
      const warnStub = sandbox.stub(console, 'warn')

      const result = await uut._mirrorToLighthouse(CID, 1000)

      assert.deepEqual(result, { status: 'error' })
      // PIN-CID, then the upload fallback. Neither is retried on a 4xx.
      assert.equal(fetchStub.callCount, 2)
      assert.isTrue(warnStub.calledWithMatch(`Could not mirror ${CID} to Lighthouse`))
    })

    it('should retry once on HTTP 429 and then succeed', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ ok: false, status: 429, text: 'slow down' }))
      fetchStub.onCall(1).resolves(fakeResponse({ json: { Hash: CID } }))

      const result = await uut._mirrorToLighthouse(CID, 1000)

      assert.equal(result.status, 'pinned')
      assert.equal(fetchStub.callCount, 2)
      assert.equal(uut._sleep.callCount, 1)
      assert.equal(uut._sleep.firstCall.args[0], 2000)
    })

    it('should retry once on HTTP 5xx and then fall back to upload', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      // PIN-CID: 500, then 503 (retry exhausted) -> upload fallback succeeds.
      fetchStub.onCall(0).resolves(fakeResponse({ ok: false, status: 500, text: 'boom' }))
      fetchStub.onCall(1).resolves(fakeResponse({ ok: false, status: 503, text: 'boom' }))
      fetchStub.onCall(2).resolves(fakeResponse({ json: { Hash: CID } }))

      const result = await uut._mirrorToLighthouse(CID, 1000)

      assert.equal(result.status, 'uploaded')
      assert.equal(fetchStub.callCount, 3)
      assert.equal(uut._sleep.callCount, 1)
    })

    it('should report an error when the local blockstore has no bytes', async () => {
      config.lighthouseApiKey = 'fake-key'
      sandbox.stub(uut, 'fetch').resolves(
        fakeResponse({ ok: false, status: 400, text: 'nope' })
      )
      sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'cat').callsFake(async function * () {})
      sandbox.stub(console, 'warn')

      const result = await uut._mirrorToLighthouse(CID, 1000)

      assert.equal(result.status, 'error')
    })

    it('should still succeed when recording the status fails', async () => {
      config.lighthouseApiKey = 'fake-key'
      sandbox.stub(uut, 'fetch').resolves(fakeResponse({ json: { Hash: CID } }))
      sandbox.stub(console, 'warn')

      const pinData = {
        cid: CID,
        save: async () => { throw new Error('db down') }
      }

      const result = await uut._mirrorToLighthouse(CID, 1000, pinData)

      assert.equal(result.status, 'pinned')
      assert.equal(pinData.lighthouseStatus, 'pinned')
    })

    it('should not set lighthouseCid when the response carries no CID', async () => {
      config.lighthouseApiKey = 'fake-key'
      sandbox.stub(uut, 'fetch').resolves(fakeResponse({ json: { ok: true } }))

      const pinData = { cid: CID, save: async () => { } }
      const result = await uut._mirrorToLighthouse(CID, 1000, pinData)

      assert.equal(result.status, 'pinned')
      assert.notProperty(pinData, 'lighthouseCid')
    })
  })

  describe('#_lighthouseResponseCid', () => {
    it('should read a flat upload response', () => {
      assert.equal(uut._lighthouseResponseCid({ Hash: CID }), CID)
    })

    it('should read a wrapped API response', () => {
      assert.equal(uut._lighthouseResponseCid({ data: { Hash: CID } }), CID)
      assert.equal(uut._lighthouseResponseCid({ data: { cid: CID } }), CID)
    })

    it('should return undefined for an unusable response', () => {
      assert.isUndefined(uut._lighthouseResponseCid())
      assert.isUndefined(uut._lighthouseResponseCid({}))
    })
  })
})
