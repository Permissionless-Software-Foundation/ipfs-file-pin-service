/*
  Unit tests for the timer-controller.js Controller library
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Local libraries
import TimerControllers from '../../../src/controllers/timer-controllers.js'
import adapters from '../mocks/adapters/index.js'
import UseCasesMock from '../mocks/use-cases/index.js'
import config from '../../../config/index.js'

// Helper: mongoose-style chainable find().sort().limit() that resolves to docs.
function chainableFind (docs) {
  const query = {
    sort () { return this },
    limit () { return Promise.resolve(docs) }
  }
  return query
}

describe('#Timer-Controllers', () => {
  let uut
  let sandbox

  beforeEach(() => {
    sandbox = sinon.createSandbox()

    const useCases = new UseCasesMock()
    uut = new TimerControllers({ adapters, useCases })
  })

  afterEach(() => {
    sandbox.restore()

    uut.stopTimers()
  })

  describe('#constructor', () => {
    it('should throw an error if adapters are not passed in', () => {
      try {
        uut = new TimerControllers()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Adapters library required when instantiating Timer Controller libraries.'
        )
      }
    })

    it('should throw an error if useCases are not passed in', () => {
      try {
        uut = new TimerControllers({ adapters })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Use Cases library required when instantiating Timer Controller libraries.'
        )
      }
    })
  })

  describe('#startTimers', () => {
    it('should start the timers without clearDownloadTries or autoReboot', () => {
      const result = uut.startTimers()

      assert.equal(result, true)
      assert.equal(typeof uut.clearDownloadTries, 'undefined')
      assert.equal(typeof uut.autoReboot, 'undefined')
      assert.equal(typeof uut.rebootHandle, 'undefined')

      uut.stopTimers()
    })
  })

  describe('#pinCids', () => {
    it('should retrieve unpinned pin models and try to pin them', async () => {
      const hotPathPin = { cid: 'cid-hot', downloadTries: 0, dataPinned: false }

      sandbox.stub(uut.adapters.localdb.Pins, 'find')
        .onFirstCall().returns(chainableFind([hotPathPin]))
        .onSecondCall().returns(chainableFind([]))

      const pinSpy = sandbox.stub(uut.useCases.ipfs, 'pinCidForTimerController').resolves()
      uut.useCases.ipfs.retryQueue = {
        validationQueue: { size: 0 }
      }
      uut.useCases.ipfs.pinTrackerCnt = 0
      sandbox.stub(uut.useCases.ipfs, 'pinIsBeingTracked').returns(false)

      const result = await uut.pinCids()

      assert.equal(result, true)
      assert.equal(pinSpy.callCount, 1)
      assert.equal(pinSpy.firstCall.args[0].cid, 'cid-hot')
    })

    it('should skip in-flight CIDs', async () => {
      const hotPathPin = { cid: 'cid-inflight', downloadTries: 0, dataPinned: false }

      sandbox.stub(uut.adapters.localdb.Pins, 'find')
        .onFirstCall().returns(chainableFind([hotPathPin]))
        .onSecondCall().returns(chainableFind([]))

      const pinSpy = sandbox.stub(uut.useCases.ipfs, 'pinCidForTimerController').resolves()
      uut.useCases.ipfs.retryQueue = {
        validationQueue: { size: 0 }
      }
      uut.useCases.ipfs.pinTrackerCnt = 0
      sandbox.stub(uut.useCases.ipfs, 'pinIsBeingTracked').returns(true)

      const result = await uut.pinCids()

      assert.equal(result, true)
      assert.equal(pinSpy.callCount, 0)
    })

    it('should include quarantine pins when hot-path leaves slots', async () => {
      const quarantinePin = {
        cid: 'cid-quarantine',
        downloadTries: 7,
        dataPinned: false,
        lastDownloadAttempt: Date.now() - (60000 * 60 * 7)
      }

      sandbox.stub(uut.adapters.localdb.Pins, 'find')
        .onFirstCall().returns(chainableFind([]))
        .onSecondCall().returns(chainableFind([quarantinePin]))

      const pinSpy = sandbox.stub(uut.useCases.ipfs, 'pinCidForTimerController').resolves()
      uut.useCases.ipfs.retryQueue = {
        validationQueue: { size: 0 }
      }
      uut.useCases.ipfs.pinTrackerCnt = 0
      sandbox.stub(uut.useCases.ipfs, 'pinIsBeingTracked').returns(false)

      const result = await uut.pinCids()

      assert.equal(result, true)
      assert.equal(pinSpy.callCount, 1)
      assert.equal(pinSpy.firstCall.args[0].cid, 'cid-quarantine')
    })

    it('should skip enqueue when no download slots are available', async () => {
      const pinSpy = sandbox.stub(uut.useCases.ipfs, 'pinCidForTimerController').resolves()
      uut.useCases.ipfs.retryQueue = {
        validationQueue: { size: 100 }
      }
      uut.useCases.ipfs.pinTrackerCnt = 0
      const findSpy = sandbox.stub(uut.adapters.localdb.Pins, 'find')

      const result = await uut.pinCids()

      assert.equal(result, true)
      assert.equal(pinSpy.callCount, 0)
      assert.equal(findSpy.callCount, 0)
    })

    it('should return false on error', async () => {
      uut.useCases.ipfs.retryQueue = {
        validationQueue: { size: 0 }
      }
      sandbox.stub(uut.adapters.localdb.Pins, 'find').throws(new Error('test error'))

      const result = await uut.pinCids()

      assert.equal(result, false)
    })
  })

  describe('#cleanUsage', () => {
    it('should kick off the Use Case', async () => {
      const result = await uut.cleanUsage()

      assert.equal(result, true)
    })

    it('should return false on error', async () => {
      sandbox.stub(uut.useCases.usage, 'cleanUsage').throws(new Error('test error'))
      const result = await uut.cleanUsage()

      assert.equal(result, false)
    })
  })

  describe('#reportQueueSize', () => {
    it('should return the size of the validation queue', async () => {
      // Mock dependencies and force desired code path
      const mockSizeValue = 7
      uut.useCases.ipfs.retryQueue = {
        validationQueue: {
          size: mockSizeValue
        }
      }
      const result = await uut.reportQueueSize()

      assert.equal(result, mockSizeValue)
    })

    it('should return false on error', async () => {
      // Mock dependencies and force desired code path
      uut.useCases.ipfs.retryQueue = null
      const result = await uut.reportQueueSize()

      assert.isFalse(result)
    })
  })

  describe('#backupUsage', () => {
    it('should kick off the Use Case', async () => {
      const result = await uut.backupUsage()

      assert.equal(result, true)
    })

    it('should return false on error', async () => {
      sandbox.stub(uut.useCases.usage, 'clearUsage').throws(new Error('test error'))
      // sandbox.stub(uut.useCases.usage, 'saveUsage').throws(new Error('test error'))

      const result = await uut.backupUsage()

      assert.equal(result, false)
    })
  })
  describe('#retryMirror', () => {
    // Helper: mongoose-style chainable that records the query/sort/limit and
    // resolves to the supplied docs.
    function recordingFind (docs) {
      const query = {
        sortArgs: null,
        limitArgs: null,
        sort (arg) { this.sortArgs = arg; return this },
        limit (arg) { this.limitArgs = arg; return Promise.resolve(docs) }
      }
      return query
    }

    it('should select due error pins with the expected query, sort and limit', async () => {
      config.mirrorRetryMaxTries = 3
      config.mirrorRetryBatchSize = 10

      const query = recordingFind([])
      const findStub = sandbox.stub(uut.adapters.localdb.Pins, 'find').returns(query)
      sandbox.stub(console, 'log')

      const before = Date.now()
      const result = await uut.retryMirror()
      const after = Date.now()

      assert.equal(result, true)
      assert.equal(findStub.callCount, 1)

      const selector = findStub.firstCall.args[0]
      assert.equal(selector.dataPinned, true)
      assert.equal(selector.validClaim, true)
      assert.equal(selector.lighthouseStatus, 'error')

      const triesClause = selector.$and[0].$or
      const dueClause = selector.$and[1].$or
      const ltClause = triesClause.find(c => c.mirrorTries && c.mirrorTries.$lt === 3)
      assert.isOk(ltClause)
      // Legacy records missing the bookkeeping fields are eligible.
      assert.isOk(triesClause.find(c => c.mirrorTries && c.mirrorTries.$exists === false))
      assert.isOk(triesClause.find(c => c.mirrorTries === null))

      const due = dueClause.find(c => c.nextMirrorRetryAt && typeof c.nextMirrorRetryAt.$lte === 'number')
      assert.isOk(due)
      assert.isAtLeast(due.nextMirrorRetryAt.$lte, before)
      assert.isAtMost(due.nextMirrorRetryAt.$lte, after)
      assert.isOk(dueClause.find(c => c.nextMirrorRetryAt && c.nextMirrorRetryAt.$exists === false))
      assert.isOk(dueClause.find(c => c.nextMirrorRetryAt === null))

      assert.deepEqual(query.sortArgs, { mirrorTries: 1, recordTime: -1 })
      assert.equal(query.limitArgs, 10)
    })

    it('should emit the exhausted alert exactly once on the run that reaches maxTries', async () => {
      config.mirrorRetryMaxTries = 3
      config.mirrorRetryBatchSize = 10

      const pin = {
        cid: 'cid-exhausted',
        mirrorTries: 2,
        lighthouseStatus: 'error',
        nextMirrorRetryAt: 0
      }
      sandbox.stub(uut.adapters.localdb.Pins, 'find').returns(recordingFind([pin]))

      const retryStub = sandbox.stub(uut.useCases.ipfs, 'retryMirrorForPin').callsFake(async p => {
        p.mirrorTries = (p.mirrorTries || 0) + 1
        return { status: 'error' }
      })
      const errorStub = sandbox.stub(console, 'error')
      const logStub = sandbox.stub(console, 'log')

      const result = await uut.retryMirror()

      assert.equal(result, true)
      assert.equal(retryStub.callCount, 1)
      assert.equal(errorStub.callCount, 1)
      assert.equal(
        errorStub.firstCall.args[0],
        'ALERT: Lighthouse mirror exhausted for CID cid-exhausted (3 tries). Manual attention required. The pin remains locally pinned; gateway retrieval unavailable until healed.'
      )
      assert.isTrue(logStub.calledWithMatch('1 candidates, 0 re-uploaded, 1 still failing'))
    })

    it('should not alert again for a pin already exhausted before this run', async () => {
      config.mirrorRetryMaxTries = 3

      const pin = {
        cid: 'cid-already-exhausted',
        mirrorTries: 3,
        lighthouseStatus: 'error',
        nextMirrorRetryAt: 0
      }
      sandbox.stub(uut.adapters.localdb.Pins, 'find').returns(recordingFind([pin]))
      sandbox.stub(uut.useCases.ipfs, 'retryMirrorForPin').callsFake(async p => {
        p.mirrorTries = (p.mirrorTries || 0) + 1
        return { status: 'error' }
      })
      const errorStub = sandbox.stub(console, 'error')
      sandbox.stub(console, 'log')

      const result = await uut.retryMirror()

      assert.equal(result, true)
      assert.equal(errorStub.callCount, 0)
    })

    it('should count uploaded and failing candidates in the summary line', async () => {
      config.mirrorRetryMaxTries = 3

      const goodPin = { cid: 'cid-healed', mirrorTries: 1, lighthouseStatus: 'error', nextMirrorRetryAt: 0 }
      const badPin = { cid: 'cid-still-bad', mirrorTries: 0, lighthouseStatus: 'error', nextMirrorRetryAt: 0 }
      sandbox.stub(uut.adapters.localdb.Pins, 'find').returns(recordingFind([goodPin, badPin]))

      sandbox.stub(uut.useCases.ipfs, 'retryMirrorForPin').callsFake(async p => {
        if (p.cid === 'cid-healed') {
          p.mirrorTries = 0
          p.lighthouseStatus = 'uploaded'
          return { status: 'uploaded', lighthouseCid: p.cid }
        }
        p.mirrorTries = (p.mirrorTries || 0) + 1
        return { status: 'error' }
      })
      const logStub = sandbox.stub(console, 'log')
      const errorStub = sandbox.stub(console, 'error')

      const result = await uut.retryMirror()

      assert.equal(result, true)
      assert.isTrue(logStub.calledWithMatch('retryMirror() Timer Controller: 2 candidates, 1 re-uploaded, 1 still failing'))
      assert.equal(errorStub.callCount, 0)
    })

    it('should return false on error', async () => {
      sandbox.stub(uut.adapters.localdb.Pins, 'find').throws(new Error('db down'))
      sandbox.stub(console, 'error')
      sandbox.stub(console, 'log')

      const result = await uut.retryMirror()

      assert.equal(result, false)
    })
  })
})
