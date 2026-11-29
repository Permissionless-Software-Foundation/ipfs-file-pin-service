/*
  Unit tests for the optional Lighthouse mirror in the IPFS use case library.

  The HTTP layer is mocked (uut.fetch) so these tests never touch the network.
  The mirror uploads bytes with kubo-compatible query parameters, checks the
  CID Lighthouse reports, then verifies the copy through the gateway. PIN-CID
  is deliberately not attempted.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Local libraries
import IpfsUseCases from '../../../src/use-cases/ipfs.js'
import adapters from '../mocks/adapters/index.js'
import config from '../../../config/index.js'

const CID = 'bafybeidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'
const FILE_CID = 'bafkreidmxb6au63p6t7wxglks3t6rxgt6t26f3gx26ezamenznkjdnwqta'
const UPLOAD_URL = 'https://upload.example'
const GATEWAY = 'https://gw.example/ipfs/'
const ADD_URL = `${UPLOAD_URL}/api/v0/add?wrap-with-directory=true&cid-version=1&raw-leaves=true&pin=true`

// Minimal stand-in for a fetch Response.
function fakeResponse ({ ok = true, status = 200, text = '', headers = {} } = {}) {
  return {
    ok,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
    headers: {
      get: name => headers[name.toLowerCase()] ?? headers[name] ?? null
    }
  }
}

// One newline-delimited /api/v0/add response: the file entry followed by the
// wrapping directory entry (Name === '').
function addBody (wrappingCid = CID, filename = 'test.png') {
  return [
    JSON.stringify({ Name: filename, Hash: FILE_CID, Size: '2' }),
    JSON.stringify({ Name: '', Hash: wrappingCid, Size: '1000' })
  ].join('\n')
}

function headOk ({ length = 1000 } = {}) {
  return fakeResponse({ headers: { 'content-length': String(length) } })
}

describe('#lighthouse-mirror', () => {
  let uut
  let sandbox
  let originalConfig

  beforeEach(() => {
    sandbox = sinon.createSandbox()

    uut = new IpfsUseCases({ adapters })

    // Keep the shared config object from leaking values between tests.
    originalConfig = {
      lighthouseApiKey: config.lighthouseApiKey,
      lighthouseUploadUrl: config.lighthouseUploadUrl,
      lighthouseGateway: config.lighthouseGateway,
      lighthouseVerifyAttempts: config.lighthouseVerifyAttempts,
      lighthouseVerifyDelayMs: config.lighthouseVerifyDelayMs
    }

    config.lighthouseUploadUrl = UPLOAD_URL
    config.lighthouseGateway = GATEWAY
    config.lighthouseVerifyAttempts = 3
    config.lighthouseVerifyDelayMs = 2000

    // The retry/verification delays are not what these tests are about.
    sandbox.stub(uut, '_sleep').resolves()
  })

  afterEach(() => {
    sandbox.restore()
    Object.assign(config, originalConfig)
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

    it('should upload the bytes, match the CID and verify through the gateway', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ text: addBody() }))
      fetchStub.onCall(1).resolves(headOk())

      const pinData = { cid: CID, filename: 'test.png', save: async () => { } }
      const saveSpy = sandbox.spy(pinData, 'save')

      const result = await uut._mirrorToLighthouse(CID, 1000, pinData)

      assert.deepEqual(result, { status: 'uploaded', lighthouseCid: CID })
      assert.equal(fetchStub.callCount, 2)

      const [url, options] = fetchStub.firstCall.args
      assert.equal(url, ADD_URL)
      assert.equal(options.method, 'POST')
      assert.equal(options.headers.Authorization, 'Bearer fake-key')
      // Plain fetch + FormData, no new runtime dependency.
      assert.instanceOf(options.body, globalThis.FormData)
      assert.instanceOf(options.body.get('file'), globalThis.Blob)

      // The copy is only reported after a HEAD against the gateway.
      const [verifyUrl, verifyOptions] = fetchStub.secondCall.args
      assert.equal(verifyUrl, `${GATEWAY}${CID}/test.png`)
      assert.equal(verifyOptions.method, 'HEAD')

      // The status is recorded on the model, best-effort.
      assert.equal(pinData.lighthouseStatus, 'uploaded')
      assert.equal(pinData.lighthouseCid, CID)
      assert.equal(saveSpy.callCount, 1)
    })

    it('should report an error when Lighthouse reports a different CID', async () => {
      config.lighthouseApiKey = 'fake-key'
      const otherCid = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
      const fetchStub = sandbox.stub(uut, 'fetch').resolves(
        fakeResponse({ text: addBody(otherCid) })
      )
      const warnStub = sandbox.stub(console, 'warn')

      const pinData = { cid: CID, filename: 'test.png', save: async () => { } }
      const result = await uut._mirrorToLighthouse(CID, 1000, pinData)

      assert.deepEqual(result, { status: 'error' })
      // No gateway verification is attempted for a mismatched copy.
      assert.equal(fetchStub.callCount, 1)
      assert.equal(pinData.lighthouseStatus, 'error')
      assert.notProperty(pinData, 'lighthouseCid')
      assert.isTrue(warnStub.calledWithMatch(`Could not mirror ${CID} to Lighthouse`))
      assert.isTrue(warnStub.calledWithMatch(`expected ${CID}`))
    })

    it('should report an error when the upload is rejected', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch').resolves(
        fakeResponse({ ok: false, status: 400, text: 'nope' })
      )
      const warnStub = sandbox.stub(console, 'warn')

      const result = await uut._mirrorToLighthouse(CID, 1000)

      assert.deepEqual(result, { status: 'error' })
      // A 4xx is not retried.
      assert.equal(fetchStub.callCount, 1)
      assert.isTrue(warnStub.calledWithMatch(`Could not mirror ${CID} to Lighthouse`))
    })

    it('should retry once on HTTP 429 and then succeed', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ ok: false, status: 429, text: 'slow down' }))
      fetchStub.onCall(1).resolves(fakeResponse({ text: addBody() }))
      fetchStub.onCall(2).resolves(headOk())

      const result = await uut._mirrorToLighthouse(CID, 1000)

      assert.equal(result.status, 'uploaded')
      assert.equal(fetchStub.callCount, 3)
      assert.equal(uut._sleep.callCount, 1)
      assert.equal(uut._sleep.firstCall.args[0], 2000)
    })

    it('should retry once on HTTP 5xx and then succeed', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ ok: false, status: 503, text: 'boom' }))
      fetchStub.onCall(1).resolves(fakeResponse({ text: addBody() }))
      fetchStub.onCall(2).resolves(headOk())

      const result = await uut._mirrorToLighthouse(CID, 1000)

      assert.equal(result.status, 'uploaded')
      assert.equal(fetchStub.callCount, 3)
      assert.equal(uut._sleep.callCount, 1)
    })

    it('should report an error when the gateway never serves the copy', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ text: addBody() }))
      fetchStub.onCall(1).resolves(fakeResponse({ ok: false, status: 404 }))
      fetchStub.onCall(2).resolves(fakeResponse({ ok: false, status: 404 }))
      fetchStub.onCall(3).resolves(fakeResponse({ ok: false, status: 404 }))
      const warnStub = sandbox.stub(console, 'warn')

      const pinData = { cid: CID, filename: 'test.png', save: async () => { } }
      const result = await uut._mirrorToLighthouse(CID, 1000, pinData)

      assert.deepEqual(result, { status: 'error' })
      assert.equal(pinData.lighthouseStatus, 'error')
      // One upload plus three HEAD attempts.
      assert.equal(fetchStub.callCount, 4)
      // Two delays between three attempts.
      assert.equal(uut._sleep.callCount, 2)
      assert.isTrue(warnStub.calledWithMatch(`Could not mirror ${CID} to Lighthouse`))
    })

    it('should report an error when the local blockstore has no bytes', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'cat').callsFake(async function * () {})
      sandbox.stub(console, 'warn')

      const result = await uut._mirrorToLighthouse(CID, 1000)

      assert.equal(result.status, 'error')
      assert.equal(fetchStub.callCount, 0)
    })

    it('should still succeed when recording the status fails', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ text: addBody() }))
      fetchStub.onCall(1).resolves(headOk())
      sandbox.stub(console, 'warn')

      const pinData = {
        cid: CID,
        filename: 'test.png',
        save: async () => { throw new Error('db down') }
      }

      const result = await uut._mirrorToLighthouse(CID, 1000, pinData)

      assert.equal(result.status, 'uploaded')
      assert.equal(pinData.lighthouseStatus, 'uploaded')
    })

    it('should verify even when the upload response carries no CID', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ text: '' }))
      fetchStub.onCall(1).resolves(headOk())

      const pinData = { cid: CID, filename: 'test.png', save: async () => { } }
      const result = await uut._mirrorToLighthouse(CID, 1000, pinData)

      assert.deepEqual(result, { status: 'uploaded', lighthouseCid: CID })
    })
  })

  describe('#_parseAddedCid', () => {
    it('should prefer the wrapping-directory entry in an NDJSON response', () => {
      assert.equal(uut._parseAddedCid(addBody()), CID)
    })

    it('should fall back to the single-file entry when there is no wrapping directory', () => {
      const body = JSON.stringify({ Name: 'test.png', Hash: FILE_CID, Size: '2' })
      assert.equal(uut._parseAddedCid(body), FILE_CID)
    })

    it('should skip blank and malformed lines', () => {
      const body = [
        '',
        'not json',
        JSON.stringify({ Name: 'test.png', Hash: FILE_CID, Size: '2' }),
        '',
        JSON.stringify({ Name: '', Hash: CID, Size: '1000' })
      ].join('\n')
      assert.equal(uut._parseAddedCid(body), CID)
      assert.isNull(uut._parseAddedCid(''))
    })
  })

  describe('#_lighthouseResponseCid', () => {
    it('should read a flat upload response object', () => {
      assert.equal(uut._lighthouseResponseCid({ Hash: CID }), CID)
    })

    it('should read a wrapped API response', () => {
      assert.equal(uut._lighthouseResponseCid({ data: { Hash: CID } }), CID)
      assert.equal(uut._lighthouseResponseCid({ data: { cid: CID } }), CID)
    })

    it('should read a newline-delimited add response', () => {
      assert.equal(uut._lighthouseResponseCid(addBody()), CID)
    })

    it('should return undefined for an unusable response', () => {
      assert.isUndefined(uut._lighthouseResponseCid())
      assert.isUndefined(uut._lighthouseResponseCid({}))
    })
  })
})
