/*
  Unit tests for the optional Lighthouse mirror in the IPFS use case library.

  The HTTP layer is mocked (uut.fetch) so these tests never touch the network.
  The mirror uploads bytes as a plain (unwrapped) single file, checks the CID
  Lighthouse reports against the stored file CID, then verifies the copy at the
  bare-CID gateway URL. PIN-CID is deliberately not attempted.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Local libraries
import IpfsUseCases from '../../../src/use-cases/ipfs.js'
import adapters from '../mocks/adapters/index.js'
import config from '../../../config/index.js'

// The pin service stores plain single-file CIDs (CIDv1, raw leaves).
const FILE_CID = 'bafkreidpnitknnvjqwlijod3p3ieejrcrfgkbsez6o2fy73ex3k7eawrty'
// A directory CID, like the one Lighthouse returns when an upload is wrapped.
const DIR_CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
const UPLOAD_URL = 'https://upload.example'
const GATEWAY = 'https://gw.example/ipfs/'
const ADD_URL = `${UPLOAD_URL}/api/v0/add?cid-version=1&raw-leaves=true&pin=true`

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

// A single-file (unwrapped) /api/v0/add response: one named entry carrying the
// plain file CID, which is what the mirror actually asks Lighthouse for.
function addBody (cid = FILE_CID, filename = 'test.png') {
  return JSON.stringify({ Name: filename, Hash: cid, Size: '2' })
}

// A wrapped /api/v0/add response: file entry plus the wrapping directory entry
// (Name === ''). The parser still supports this shape defensively, even though
// LIGHTHOUSE_ADD_QUERY no longer requests wrapping.
function wrappedAddBody (dirCid = DIR_CID, filename = 'test.png') {
  return [
    JSON.stringify({ Name: filename, Hash: FILE_CID, Size: '2' }),
    JSON.stringify({ Name: '', Hash: dirCid, Size: '1000' })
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
      lighthouseVerifyDelayMs: config.lighthouseVerifyDelayMs,
      mirrorRetryBaseDelayMs: config.mirrorRetryBaseDelayMs,
      mirrorRetryMaxDelayMs: config.mirrorRetryMaxDelayMs,
      mirrorRetryMaxTries: config.mirrorRetryMaxTries
    }

    config.lighthouseUploadUrl = UPLOAD_URL
    config.lighthouseGateway = GATEWAY
    config.lighthouseVerifyAttempts = 3
    config.lighthouseVerifyDelayMs = 2000
    config.mirrorRetryBaseDelayMs = 300000
    config.mirrorRetryMaxDelayMs = 86400000
    config.mirrorRetryMaxTries = 3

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

      const result = await uut._mirrorToLighthouse(FILE_CID, 1000, {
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

      const pinData = { cid: FILE_CID, filename: 'test.png', save: async () => { } }
      const saveSpy = sandbox.spy(pinData, 'save')

      const result = await uut._mirrorToLighthouse(FILE_CID, 1000, pinData)

      assert.deepEqual(result, { status: 'uploaded', lighthouseCid: FILE_CID })
      assert.equal(fetchStub.callCount, 2)

      const [url, options] = fetchStub.firstCall.args
      assert.equal(url, ADD_URL)
      // No wrapping directory: an unwrapped upload keeps the plain file CID.
      assert.notInclude(url, 'wrap-with-directory')
      assert.equal(options.method, 'POST')
      assert.equal(options.headers.Authorization, 'Bearer fake-key')
      // Plain fetch + FormData, no new runtime dependency.
      assert.instanceOf(options.body, globalThis.FormData)
      assert.instanceOf(options.body.get('file'), globalThis.Blob)

      // The copy is only reported after a HEAD against the gateway, at the
      // bare-CID URL: an unwrapped single-file copy 404s on /<cid>/<filename>.
      const [verifyUrl, verifyOptions] = fetchStub.secondCall.args
      assert.equal(verifyUrl, `${GATEWAY}${FILE_CID}`)
      assert.notInclude(verifyUrl, 'test.png')
      assert.equal(verifyOptions.method, 'HEAD')

      // The status is recorded on the model, best-effort.
      assert.equal(pinData.lighthouseStatus, 'uploaded')
      assert.equal(pinData.lighthouseCid, FILE_CID)
      assert.equal(saveSpy.callCount, 1)
    })

    it('should report an error when Lighthouse reports a different CID', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch').resolves(
        fakeResponse({ text: addBody(DIR_CID) })
      )
      const warnStub = sandbox.stub(console, 'warn')

      const pinData = { cid: FILE_CID, filename: 'test.png', save: async () => { } }
      const result = await uut._mirrorToLighthouse(FILE_CID, 1000, pinData)

      assert.deepEqual(result, { status: 'error' })
      // No gateway verification is attempted for a mismatched copy.
      assert.equal(fetchStub.callCount, 1)
      assert.equal(pinData.lighthouseStatus, 'error')
      assert.notProperty(pinData, 'lighthouseCid')
      assert.isTrue(warnStub.calledWithMatch(`Could not mirror ${FILE_CID} to Lighthouse`))
      assert.isTrue(warnStub.calledWithMatch(`expected ${FILE_CID}`))
    })

    // Regression: with wrap-with-directory Lighthouse returned a directory CID
    // for every upload, so the CID guard always threw and every mirror was
    // recorded as an error. A directory CID must still be rejected, but
    // gracefully - and a matching file CID must succeed.
    it('should error without crashing when a wrapped directory CID comes back', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch').resolves(
        fakeResponse({ text: wrappedAddBody(DIR_CID) })
      )
      sandbox.stub(console, 'warn')

      const pinData = { cid: FILE_CID, filename: 'test.png', save: async () => { } }

      // Never throws, even though the CIDs differ.
      const result = await uut._mirrorToLighthouse(FILE_CID, 1000, pinData)

      assert.deepEqual(result, { status: 'error' })
      assert.equal(pinData.lighthouseStatus, 'error')
      assert.notProperty(pinData, 'lighthouseCid')
      // Upload only: the mismatched copy is never verified.
      assert.equal(fetchStub.callCount, 1)
    })

    it('should accept an unwrapped file CID and verify at the bare CID URL', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ text: addBody(FILE_CID) }))
      fetchStub.onCall(1).resolves(headOk())

      const pinData = { cid: FILE_CID, filename: 'test.png', save: async () => { } }
      const result = await uut._mirrorToLighthouse(FILE_CID, 1000, pinData)

      assert.deepEqual(result, { status: 'uploaded', lighthouseCid: FILE_CID })
      assert.equal(fetchStub.secondCall.args[0], `${GATEWAY}${FILE_CID}`)
    })

    it('should report an error when the upload is rejected', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch').resolves(
        fakeResponse({ ok: false, status: 400, text: 'nope' })
      )
      const warnStub = sandbox.stub(console, 'warn')

      const result = await uut._mirrorToLighthouse(FILE_CID, 1000)

      assert.deepEqual(result, { status: 'error' })
      // A 4xx is not retried.
      assert.equal(fetchStub.callCount, 1)
      assert.isTrue(warnStub.calledWithMatch(`Could not mirror ${FILE_CID} to Lighthouse`))
    })

    it('should retry once on HTTP 429 and then succeed', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ ok: false, status: 429, text: 'slow down' }))
      fetchStub.onCall(1).resolves(fakeResponse({ text: addBody() }))
      fetchStub.onCall(2).resolves(headOk())

      const result = await uut._mirrorToLighthouse(FILE_CID, 1000)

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

      const result = await uut._mirrorToLighthouse(FILE_CID, 1000)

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

      const pinData = { cid: FILE_CID, filename: 'test.png', save: async () => { } }
      const result = await uut._mirrorToLighthouse(FILE_CID, 1000, pinData)

      assert.deepEqual(result, { status: 'error' })
      assert.equal(pinData.lighthouseStatus, 'error')
      // One upload plus three HEAD attempts, all at the bare CID URL.
      assert.equal(fetchStub.callCount, 4)
      assert.equal(fetchStub.secondCall.args[0], `${GATEWAY}${FILE_CID}`)
      // Two delays between three attempts.
      assert.equal(uut._sleep.callCount, 2)
      assert.isTrue(warnStub.calledWithMatch(`Could not mirror ${FILE_CID} to Lighthouse`))
    })

    it('should report an error when the local blockstore has no bytes', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      sandbox.stub(uut.adapters.ipfs.ipfs.fs, 'cat').callsFake(async function * () {})
      sandbox.stub(console, 'warn')

      const result = await uut._mirrorToLighthouse(FILE_CID, 1000)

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
        cid: FILE_CID,
        filename: 'test.png',
        save: async () => { throw new Error('db down') }
      }

      const result = await uut._mirrorToLighthouse(FILE_CID, 1000, pinData)

      assert.equal(result.status, 'uploaded')
      assert.equal(pinData.lighthouseStatus, 'uploaded')
    })

    it('should verify even when the upload response carries no CID', async () => {
      config.lighthouseApiKey = 'fake-key'
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ text: '' }))
      fetchStub.onCall(1).resolves(headOk())

      const pinData = { cid: FILE_CID, filename: 'test.png', save: async () => { } }
      const result = await uut._mirrorToLighthouse(FILE_CID, 1000, pinData)

      assert.deepEqual(result, { status: 'uploaded', lighthouseCid: FILE_CID })
    })
  })

  describe('#_lighthouseGatewayUrl', () => {
    it('should build the bare-CID URL with no filename suffix', () => {
      assert.equal(uut._lighthouseGatewayUrl(FILE_CID), `${GATEWAY}${FILE_CID}`)
    })

    it('should normalize a gateway base without a trailing slash', () => {
      config.lighthouseGateway = 'https://gw.example/ipfs'
      assert.equal(uut._lighthouseGatewayUrl(FILE_CID), `${GATEWAY}${FILE_CID}`)
    })

    it('should fall back to the Lighthouse gateway default', () => {
      config.lighthouseGateway = ''
      assert.equal(
        uut._lighthouseGatewayUrl(FILE_CID),
        `https://gateway.lighthouse.storage/ipfs/${FILE_CID}`
      )
    })
  })

  describe('#_parseAddedCid', () => {
    it('should read the single-file entry from an unwrapped response', () => {
      assert.equal(uut._parseAddedCid(addBody()), FILE_CID)
    })

    it('should prefer the wrapping-directory entry when one is present', () => {
      // Defensive only: the ADD_QUERY no longer requests wrapping.
      assert.equal(uut._parseAddedCid(wrappedAddBody()), DIR_CID)
    })

    it('should skip blank and malformed lines', () => {
      const body = [
        '',
        'not json',
        JSON.stringify({ Name: 'test.png', Hash: FILE_CID, Size: '2' }),
        '',
        JSON.stringify({ Name: '', Hash: DIR_CID, Size: '1000' })
      ].join('\n')
      assert.equal(uut._parseAddedCid(body), DIR_CID)
      assert.isNull(uut._parseAddedCid(''))
    })
  })

  describe('#_lighthouseResponseCid', () => {
    it('should read a flat upload response object', () => {
      assert.equal(uut._lighthouseResponseCid({ Hash: FILE_CID }), FILE_CID)
    })

    it('should read a wrapped API response', () => {
      assert.equal(uut._lighthouseResponseCid({ data: { Hash: FILE_CID } }), FILE_CID)
      assert.equal(uut._lighthouseResponseCid({ data: { cid: FILE_CID } }), FILE_CID)
    })

    it('should read a newline-delimited add response', () => {
      assert.equal(uut._lighthouseResponseCid(addBody()), FILE_CID)
      assert.equal(uut._lighthouseResponseCid(wrappedAddBody()), DIR_CID)
    })

    it('should return undefined for an unusable response', () => {
      assert.isUndefined(uut._lighthouseResponseCid())
      assert.isUndefined(uut._lighthouseResponseCid({}))
    })
  })
  describe('#_mirrorToLighthouse retry bookkeeping', () => {
    it('should record exponential backoff on a mirror error', async () => {
      config.lighthouseApiKey = 'fake-key'
      config.mirrorRetryBaseDelayMs = 300000
      config.mirrorRetryMaxDelayMs = 86400000
      sandbox.stub(Date, 'now').returns(1000000)
      sandbox.stub(uut, 'fetch').rejects(new Error('network down'))
      sandbox.stub(console, 'warn')

      const pinData = { cid: FILE_CID, filename: 'test.png', save: async () => { } }
      const result = await uut._mirrorToLighthouse(FILE_CID, 1000, pinData)

      assert.deepEqual(result, { status: 'error' })
      assert.equal(pinData.mirrorTries, 1)
      assert.equal(pinData.lastMirrorAttempt, 1000000)
      assert.equal(pinData.nextMirrorRetryAt, 1000000 + 300000)
      assert.equal(pinData.lighthouseStatus, 'error')
    })

    it('should double the backoff for each consecutive failure', async () => {
      config.lighthouseApiKey = 'fake-key'
      sandbox.stub(Date, 'now').returns(2000000)
      sandbox.stub(uut, 'fetch').rejects(new Error('network down'))
      sandbox.stub(console, 'warn')

      const pinData = { cid: FILE_CID, filename: 'test.png', mirrorTries: 1, save: async () => { } }
      await uut._mirrorToLighthouse(FILE_CID, 1000, pinData)

      assert.equal(pinData.mirrorTries, 2)
      assert.equal(pinData.nextMirrorRetryAt, 2000000 + 600000)
    })

    it('should cap the backoff at mirrorRetryMaxDelayMs', async () => {
      config.lighthouseApiKey = 'fake-key'
      config.mirrorRetryBaseDelayMs = 300000
      config.mirrorRetryMaxDelayMs = 400000
      sandbox.stub(Date, 'now').returns(3000000)
      sandbox.stub(uut, 'fetch').rejects(new Error('network down'))
      sandbox.stub(console, 'warn')

      const pinData = { cid: FILE_CID, filename: 'test.png', mirrorTries: 5, save: async () => { } }
      await uut._mirrorToLighthouse(FILE_CID, 1000, pinData)

      assert.equal(pinData.mirrorTries, 6)
      assert.equal(pinData.nextMirrorRetryAt, 3000000 + 400000)
    })

    it('should reset mirrorTries and nextMirrorRetryAt on success', async () => {
      config.lighthouseApiKey = 'fake-key'
      sandbox.stub(Date, 'now').returns(4000000)
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ text: addBody() }))
      fetchStub.onCall(1).resolves(headOk())

      const pinData = {
        cid: FILE_CID,
        filename: 'test.png',
        mirrorTries: 2,
        lastMirrorAttempt: 1,
        nextMirrorRetryAt: 999999999,
        save: async () => { }
      }
      const result = await uut._mirrorToLighthouse(FILE_CID, 1000, pinData)

      assert.deepEqual(result, { status: 'uploaded', lighthouseCid: FILE_CID })
      assert.equal(pinData.mirrorTries, 0)
      assert.equal(pinData.lastMirrorAttempt, 4000000)
      assert.equal(pinData.nextMirrorRetryAt, 0)
      assert.equal(pinData.lighthouseStatus, 'uploaded')
    })
  })

  describe('#_lighthouseVerify bustCache', () => {
    it('should add a cache-buster to every attempt URL and check the bare URL after success', async () => {
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(fakeResponse({ ok: false, status: 404 }))
      fetchStub.onCall(1).resolves(fakeResponse({ ok: false, status: 404 }))
      fetchStub.onCall(2).resolves(headOk())
      fetchStub.onCall(3).resolves(headOk())

      const result = await uut._lighthouseVerify(FILE_CID, 1000, { bustCache: true })

      assert.isTrue(result)
      assert.equal(fetchStub.callCount, 4)
      for (let i = 0; i < 3; i++) {
        assert.match(fetchStub.getCall(i).args[0], new RegExp(`^${GATEWAY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${FILE_CID}\\?nocache=\\d+$`))
        assert.equal(fetchStub.getCall(i).args[1].method, 'HEAD')
      }
      // The extra bare-URL check carries no buster.
      assert.equal(fetchStub.getCall(3).args[0], `${GATEWAY}${FILE_CID}`)
    })

    it('should still succeed but warn when the bare URL fails after a busted success', async () => {
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(headOk())
      fetchStub.onCall(1).resolves(fakeResponse({ ok: false, status: 404 }))
      const warnStub = sandbox.stub(console, 'warn')

      const result = await uut._lighthouseVerify(FILE_CID, 1000, { bustCache: true })

      assert.isTrue(result)
      assert.equal(fetchStub.callCount, 2)
      assert.include(fetchStub.firstCall.args[0], '?nocache=')
      assert.equal(fetchStub.secondCall.args[0], `${GATEWAY}${FILE_CID}`)
      assert.isTrue(warnStub.calledWithMatch('stale cached response'))
    })

    it('should keep the bare-URL behavior identical when bustCache is false', async () => {
      const fetchStub = sandbox.stub(uut, 'fetch')
      fetchStub.onCall(0).resolves(headOk())

      const result = await uut._lighthouseVerify(FILE_CID, 1000)

      assert.isTrue(result)
      assert.equal(fetchStub.callCount, 1)
      assert.equal(fetchStub.firstCall.args[0], `${GATEWAY}${FILE_CID}`)
      assert.notInclude(fetchStub.firstCall.args[0], 'nocache')
    })

    it('should preserve an existing query string when adding the cache-buster', () => {
      assert.match(
        uut._lighthouseCacheBustUrl('https://gw.example/ipfs/cid?foo=bar'),
        /^https:\/\/gw\.example\/ipfs\/cid\?foo=bar&nocache=\d+$/
      )
      assert.match(
        uut._lighthouseCacheBustUrl('https://gw.example/ipfs/cid'),
        /^https:\/\/gw\.example\/ipfs\/cid\?nocache=\d+$/
      )
    })
  })

  describe('#retryMirrorForPin', () => {
    function eligiblePin (overrides = {}) {
      return {
        cid: FILE_CID,
        fileSize: 1000,
        dataPinned: true,
        validClaim: true,
        lighthouseStatus: 'error',
        mirrorTries: 1,
        nextMirrorRetryAt: 0,
        save: async () => { },
        ...overrides
      }
    }

    beforeEach(() => {
      config.lighthouseApiKey = 'fake-key'
    })

    it('should retry an eligible pin with bustCache enabled', async () => {
      const mirrorStub = sandbox.stub(uut, '_mirrorToLighthouse').resolves({ status: 'uploaded', lighthouseCid: FILE_CID })
      const pin = eligiblePin()

      const result = await uut.retryMirrorForPin(pin)

      assert.deepEqual(result, { status: 'uploaded', lighthouseCid: FILE_CID })
      assert.equal(mirrorStub.callCount, 1)
      assert.deepEqual(mirrorStub.firstCall.args, [FILE_CID, 1000, pin, { bustCache: true }])
    })

    it('should skip an in-flight pin', async () => {
      sandbox.stub(uut, 'pinIsBeingTracked').returns(true)
      const mirrorStub = sandbox.stub(uut, '_mirrorToLighthouse')

      const result = await uut.retryMirrorForPin(eligiblePin())

      assert.equal(result.status, 'skipped')
      assert.equal(result.reason, 'in-flight')
      assert.equal(mirrorStub.callCount, 0)
    })

    it('should skip when no Lighthouse API key is configured', async () => {
      config.lighthouseApiKey = ''
      const mirrorStub = sandbox.stub(uut, '_mirrorToLighthouse')

      const result = await uut.retryMirrorForPin(eligiblePin())

      assert.equal(result.status, 'skipped')
      assert.equal(result.reason, 'no-api-key')
      assert.equal(mirrorStub.callCount, 0)
    })

    it('should skip when the pin is not locally pinned or not a valid claim', async () => {
      const mirrorStub = sandbox.stub(uut, '_mirrorToLighthouse')

      const unpinned = await uut.retryMirrorForPin(eligiblePin({ dataPinned: false }))
      const invalid = await uut.retryMirrorForPin(eligiblePin({ validClaim: false }))

      assert.equal(unpinned.status, 'skipped')
      assert.equal(invalid.status, 'skipped')
      assert.equal(mirrorStub.callCount, 0)
    })

    it('should skip a pin already uploaded to Lighthouse', async () => {
      const mirrorStub = sandbox.stub(uut, '_mirrorToLighthouse')

      const result = await uut.retryMirrorForPin(eligiblePin({ lighthouseStatus: 'uploaded' }))

      assert.equal(result.status, 'skipped')
      assert.equal(result.reason, 'already-uploaded')
      assert.equal(mirrorStub.callCount, 0)
    })

    it('should skip an exhausted pin', async () => {
      config.mirrorRetryMaxTries = 3
      const mirrorStub = sandbox.stub(uut, '_mirrorToLighthouse')

      const result = await uut.retryMirrorForPin(eligiblePin({ mirrorTries: 3 }))

      assert.equal(result.status, 'skipped')
      assert.equal(result.reason, 'exhausted')
      assert.equal(mirrorStub.callCount, 0)
    })

    it('should skip a pin whose retry is not yet due', async () => {
      const mirrorStub = sandbox.stub(uut, '_mirrorToLighthouse')

      const result = await uut.retryMirrorForPin(
        eligiblePin({ nextMirrorRetryAt: Date.now() + 60000 })
      )

      assert.equal(result.status, 'skipped')
      assert.equal(result.reason, 'not-due')
      assert.equal(mirrorStub.callCount, 0)
    })

    it('should never throw and report an error result', async () => {
      sandbox.stub(uut, 'pinIsBeingTracked').throws(new Error('boom'))
      sandbox.stub(console, 'warn')

      const result = await uut.retryMirrorForPin(eligiblePin())

      assert.deepEqual(result, { status: 'error' })
    })
  })
})
