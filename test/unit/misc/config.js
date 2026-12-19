/*
  Unit tests for the config directory
*/

import { assert } from 'chai'

let currentEnv

describe('#config', () => {
  before(() => {
    // Backup the current environment setting.
    currentEnv = process.env.SVC_ENV
    // Clear SVC_ENV for the first test to ensure default behavior
    delete process.env.SVC_ENV
  })

  after(() => {
    // Restore the environment setting before starting these tests.
    if (currentEnv) {
      process.env.SVC_ENV = currentEnv
    } else {
      delete process.env.SVC_ENV
    }
  })

  it('Should return development environment config by default', async () => {
    // Ensure SVC_ENV is not set for this test
    delete process.env.SVC_ENV
    const importedConfig = await import('../../../config/index.js?foo=bar0')
    const config = importedConfig.default
    // console.log('config: ', config)

    assert.equal(config.env, 'dev')
  })

  it('Should return test environment config', async () => {
    // Hack to dynamically import a library multiple times:
    // https://github.com/denoland/deno/issues/6946

    process.env.SVC_ENV = 'test'

    const importedConfig2 = await import('../../../config/index.js?foo=bar1')
    const config = importedConfig2.default
    // console.log('config: ', config)

    assert.equal(config.env, 'test')
  })

  it('Should return prod environment config', async () => {
    process.env.SVC_ENV = 'prod'

    process.env.WALLET_INTERFACE = 'web2'
    process.env.APISERVER = 'https://api.fullstack.cash/v5/'

    await import('../../../config/env/common.js?foo=bar2')
    const importedConfig3 = await import('../../../config/index.js?foo=bar2')
    const config = importedConfig3.default
    // console.log('config: ', config)

    assert.equal(config.env, 'prod')
  })
})

describe('#config BOOTSTRAP_SERVERS', () => {
  // Two representative multiaddrs, kept here so each case stays readable.
  const PEER_1 =
    '/ip4/172.18.0.3/tcp/4101/p2p/12D3KooWDDrYph3KNxASGR5a4Bjw8thVTfK6MHiNCSz6GvygXwdR'
  const PEER_2 =
    '/ip4/143.198.134.59/tcp/4101/p2p/12D3KooWHogx3RcyNiSuY6SzS8GxzTAqtDCYzy17yQ1StWaLvX9j'

  let savedValues

  before(() => {
    savedValues = {
      BOOTSTRAP_SERVERS: process.env.BOOTSTRAP_SERVERS,
      STARTUP_PEERS: process.env.STARTUP_PEERS
    }
  })

  afterEach(() => {
    // Restore the original values so other tests are unaffected.
    for (const key of Object.keys(savedValues)) {
      if (savedValues[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedValues[key]
      }
    }
  })

  // Each case re-imports the module with a unique query string, because ESM
  // caches modules and the config is evaluated once at import time.
  const importConfig = (tag) => import(`../../../config/env/common.js?${tag}`)

  it('Should be undefined when BOOTSTRAP_SERVERS is unset', async () => {
    delete process.env.BOOTSTRAP_SERVERS
    delete process.env.STARTUP_PEERS

    const config = (await importConfig('bootstrap0')).default

    assert.equal(config.bootstrapPeers, undefined)
  })

  it('Should parse a single bootstrap server', async () => {
    process.env.BOOTSTRAP_SERVERS = PEER_1

    const config = (await importConfig('bootstrap1')).default

    assert.deepEqual(config.bootstrapPeers, [PEER_1])
  })

  it('Should split a comma-delimited list and trim whitespace', async () => {
    process.env.BOOTSTRAP_SERVERS = `${PEER_1}, ${PEER_2}`

    const config = (await importConfig('bootstrap2')).default

    assert.deepEqual(config.bootstrapPeers, [PEER_1, PEER_2])
  })

  it('Should ignore blank entries', async () => {
    process.env.BOOTSTRAP_SERVERS = `${PEER_1},,  ,`

    const config = (await importConfig('bootstrap3')).default

    assert.deepEqual(config.bootstrapPeers, [PEER_1])
  })

  it('Should be undefined for an empty/whitespace-only value', async () => {
    process.env.BOOTSTRAP_SERVERS = '   '

    const config = (await importConfig('bootstrap4')).default

    assert.equal(config.bootstrapPeers, undefined)
  })

  it('Should throw on a malformed multiaddr', async () => {
    process.env.BOOTSTRAP_SERVERS = '172.18.0.3:4101'

    let threw = false
    try {
      await importConfig('bootstrap5')
    } catch (err) {
      threw = true
      assert.include(err.message, 'BOOTSTRAP_SERVERS')
    }

    assert.equal(threw, true)
  })

  it('Should honour STARTUP_PEERS as a legacy alias', async () => {
    delete process.env.BOOTSTRAP_SERVERS
    process.env.STARTUP_PEERS = PEER_2

    const config = (await importConfig('bootstrap6')).default

    assert.deepEqual(config.bootstrapPeers, [PEER_2])
  })

  it('Should prefer BOOTSTRAP_SERVERS over the STARTUP_PEERS alias', async () => {
    process.env.BOOTSTRAP_SERVERS = PEER_1
    process.env.STARTUP_PEERS = PEER_2

    const config = (await importConfig('bootstrap7')).default

    assert.deepEqual(config.bootstrapPeers, [PEER_1])
  })
})

describe('#config POOL_REGISTRY', () => {
  const KEYS = [
    'POOL_REGISTRY_CONTROLLER',
    'POOL_REGISTRY_SYNC_MS',
    'POOL_REGISTRY_MAX_STALENESS_MS',
    'POOL_REGISTRY_HISTORY_FROM',
    'POOL_REGISTRY_SEED_ADDRESS',
    'POOL_REGISTRY_SEED_VALID_FROM',
    'POOL_REGISTRY_SEED_SATS_PER_MB',
    'POOL_REGISTRY_COUNCIL_ADDRESS',
    'POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT',
    'POOL_REGISTRY_AUTH_TIER',
    'POOL_REGISTRY_AUTH_TIER_FILE',
    'ACCEPT_BCH_POOL_PAYMENT'
  ]
  const CONTROLLER = 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr'
  // The same P2PKH payload, encoded for testnet.
  const TESTNET_CONTROLLER = 'bchtest:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9u0sut59ll'
  // The PS009 v2 2-of-3 council fixture (bitcore test scalars a1/b2/c3).
  const COUNCIL_ADDRESS = 'bitcoincash:pze4t4mxj0k66hxnn664p3m4ak9hmhdlmgw787kmw9'
  const COUNCIL_REDEEM_SCRIPT = '522102438a4f623099e7c238970a8481b03d449fd45cc2c2185e739b28f28ce5342bb3' +
    '21036aa3da9b5c1d61956076cb3014ffdaa0996bacdae29ba4b89e39b4088f86ec78' +
    '2103ab5d2e79cfd621b1b027ffb24e2453ed7fb571ba9a841ff0e2473466cabd168d53ae'
  // A different 2-of-3 council vector (same shape, different hash160).
  const OTHER_COUNCIL_ADDRESS = 'bitcoincash:prkvp7vrmyyf5t93f8rdm39e8zk05h5w0sa27uxqlr'
  let saved

  before(() => {
    saved = {}
    for (const key of KEYS) saved[key] = process.env[key]
  })

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  const importConfig = (tag) => import(`../../../config/env/common.js?${tag}`)

  it('Should be disabled and inert when POOL_REGISTRY_CONTROLLER is unset', async () => {
    for (const key of KEYS) delete process.env[key]

    const config = (await importConfig('pool-registry0')).default

    assert.isNull(config.poolRegistryController)
    assert.isFalse(config.poolRegistryEnabled)
    assert.equal(config.poolRegistrySyncMs, 300000)
    assert.equal(config.poolRegistryMaxStalenessMs, 900000)
    assert.equal(config.poolRegistryHistoryFrom, 0)
    assert.isNull(config.poolRegistrySeed)
    assert.isTrue(config.acceptBchPoolPayment)
  })

  it('Should enable the registry for a valid controller', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_CONTROLLER = CONTROLLER
    process.env.POOL_REGISTRY_SYNC_MS = '60000'
    process.env.POOL_REGISTRY_HISTORY_FROM = '800000'

    const config = (await importConfig('pool-registry1')).default

    assert.equal(config.poolRegistryController, CONTROLLER)
    assert.isTrue(config.poolRegistryEnabled)
    assert.equal(config.poolRegistrySyncMs, 60000)
    assert.equal(config.poolRegistryMaxStalenessMs, 180000)
    assert.equal(config.poolRegistryHistoryFrom, 800000)
  })

  it('Should allow pool payments to be disabled without disabling the registry', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_CONTROLLER = CONTROLLER
    process.env.ACCEPT_BCH_POOL_PAYMENT = 'false'

    const config = (await importConfig('pool-registry-payments-off')).default

    assert.equal(config.poolRegistryController, CONTROLLER)
    assert.isTrue(config.poolRegistryEnabled)
    assert.isFalse(config.acceptBchPoolPayment)
    assert.isTrue(config.acceptBchPayment)
  })

  it('Should reject a zero refresh interval', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_CONTROLLER = CONTROLLER
    process.env.POOL_REGISTRY_SYNC_MS = '0'

    let threw = false
    try {
      await importConfig('pool-registry-sync0')
    } catch (err) {
      threw = true
      assert.include(err.message, 'POOL_REGISTRY_SYNC_MS')
      assert.include(err.message, 'positive')
    }

    assert.equal(threw, true)
  })

  it('Should accept an explicit maximum staleness bound', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_CONTROLLER = CONTROLLER
    process.env.POOL_REGISTRY_MAX_STALENESS_MS = '120000'

    const config = (await importConfig('pool-registry-staleness')).default

    assert.equal(config.poolRegistryMaxStalenessMs, 120000)
  })

  it('Should fail closed on a controller that is not a usable cashaddr', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_CONTROLLER = 'not-an-address'

    let threw = false
    try {
      await importConfig('pool-registry2')
    } catch (err) {
      threw = true
      assert.include(err.message, 'POOL_REGISTRY_CONTROLLER')
    }

    assert.equal(threw, true)
  })

  it('Should refuse to start with a bchtest: controller (mainnet only)', async () => {
    // The controller is auth material: a testnet address with the same 20-byte
    // hash derives the same P2PKH locking script, so it must be refused at
    // startup rather than accepted and compared.
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_CONTROLLER = TESTNET_CONTROLLER

    let threw = false
    try {
      await importConfig('pool-registry-mainnet-only')
    } catch (err) {
      threw = true
      assert.include(err.message, 'POOL_REGISTRY_CONTROLLER')
      assert.include(err.message, 'mainnet')
      assert.include(err.message, 'bchtest')
    }

    assert.equal(threw, true)
  })

  it('Should require the seed fields all-or-nothing', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_SEED_ADDRESS = CONTROLLER

    let threw = false
    try {
      await importConfig('pool-registry3')
    } catch (err) {
      threw = true
      assert.include(err.message, 'all-or-nothing')
    }

    assert.equal(threw, true)
  })

  it('Should parse a complete seed epoch', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_SEED_ADDRESS = CONTROLLER
    process.env.POOL_REGISTRY_SEED_VALID_FROM = '899000'
    process.env.POOL_REGISTRY_SEED_SATS_PER_MB = '2500'

    const config = (await importConfig('pool-registry4')).default

    assert.deepEqual(config.poolRegistrySeed, {
      address: CONTROLLER,
      validFromHeight: 899000,
      satsPerMb: 2500
    })
  })

  // ---------------------------------------------- PS009 v2 council envs

  it('Should enable the registry from the council env pair alone and default the tier to interim', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_COUNCIL_ADDRESS = COUNCIL_ADDRESS
    process.env.POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT = COUNCIL_REDEEM_SCRIPT

    const config = (await importConfig('pool-registry-council0')).default

    assert.isNull(config.poolRegistryController)
    assert.isTrue(config.poolRegistryEnabled)
    assert.equal(config.poolRegistryCouncilAddress, COUNCIL_ADDRESS)
    assert.equal(config.poolRegistryCouncilRedeemScript, COUNCIL_REDEEM_SCRIPT)
    assert.equal(config.poolRegistryAuthTier, 'interim')
    assert.isNull(config.poolRegistryAuthTierFile)
  })

  it('Should accept the both and council auth tiers and the tier-file path', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_CONTROLLER = CONTROLLER
    process.env.POOL_REGISTRY_AUTH_TIER = 'Council'
    process.env.POOL_REGISTRY_AUTH_TIER_FILE = '/run/secrets/pool-registry-tier'

    const config = (await importConfig('pool-registry-council1')).default

    assert.equal(config.poolRegistryAuthTier, 'council')
    assert.equal(config.poolRegistryAuthTierFile, '/run/secrets/pool-registry-tier')

    delete process.env.POOL_REGISTRY_AUTH_TIER
    process.env.POOL_REGISTRY_AUTH_TIER = 'both'
    const both = (await importConfig('pool-registry-council2')).default
    assert.equal(both.poolRegistryAuthTier, 'both')
  })

  it('Should refuse an unknown POOL_REGISTRY_AUTH_TIER value', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_CONTROLLER = CONTROLLER
    process.env.POOL_REGISTRY_AUTH_TIER = 'yolo'

    let threw = false
    try {
      await importConfig('pool-registry-council3')
    } catch (err) {
      threw = true
      assert.include(err.message, 'POOL_REGISTRY_AUTH_TIER')
      assert.include(err.message, 'interim, both, council')
    }

    assert.equal(threw, true)
  })

  it('Should require the council address and redeem script all-or-nothing', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_COUNCIL_ADDRESS = COUNCIL_ADDRESS

    let threw = false
    try {
      await importConfig('pool-registry-council4')
    } catch (err) {
      threw = true
      assert.include(err.message, 'POOL_REGISTRY_COUNCIL_ADDRESS')
      assert.include(err.message, 'all-or-nothing')
    }

    assert.equal(threw, true)
  })

  it('Should refuse a council address that is not the hash160 of the pinned redeem script', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_COUNCIL_ADDRESS = OTHER_COUNCIL_ADDRESS
    process.env.POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT = COUNCIL_REDEEM_SCRIPT

    let threw = false
    try {
      await importConfig('pool-registry-council5')
    } catch (err) {
      threw = true
      assert.include(err.message, 'hash160')
      assert.include(err.message, 'Refusing to enable the pool registry')
    }

    assert.equal(threw, true)
  })

  it('Should refuse a council address that is not a mainnet P2SH20 address', async () => {
    for (const key of KEYS) delete process.env[key]
    // The controller is P2PKH (type 0), so it cannot be the council address.
    process.env.POOL_REGISTRY_COUNCIL_ADDRESS = CONTROLLER
    process.env.POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT = COUNCIL_REDEEM_SCRIPT

    let threw = false
    try {
      await importConfig('pool-registry-council6')
    } catch (err) {
      threw = true
      assert.include(err.message, 'POOL_REGISTRY_COUNCIL_ADDRESS')
      assert.include(err.message, 'P2SH20')
    }

    assert.equal(threw, true)
  })

  it('Should refuse a council redeem script that is not a 2-of-3 multisig script', async () => {
    for (const key of KEYS) delete process.env[key]
    process.env.POOL_REGISTRY_COUNCIL_ADDRESS = COUNCIL_ADDRESS
    process.env.POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT = `76a914${'aa'.repeat(20)}88ac`

    let threw = false
    try {
      await importConfig('pool-registry-council7')
    } catch (err) {
      threw = true
      assert.include(err.message, 'POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT')
      assert.include(err.message, '2-of-3 multisig')
    }

    assert.equal(threw, true)
  })
})
