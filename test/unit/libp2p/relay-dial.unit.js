/*
  Regression test for the libp2p circuit-relay failures seen in production:

    ReferenceError: Cannot access 'maConn' before initialization
      at close (@libp2p/utils/dist/src/stream-to-ma-conn.js)
      at stream.abort (@libp2p/utils/dist/src/stream-to-ma-conn.js)
      at @libp2p/circuit-relay-v2/dist/src/transport/transport.js

    InvalidParametersError: Multiaddr was invalid
      at @libp2p/peer-store/dist/src/utils/dedupe-addresses.js

  Both are dependency-tree problems, not application bugs:

  1. @libp2p/utils@6.7.2 renamed the `logger` option of streamToMaConnection()
     to `log`, while @libp2p/circuit-relay-v2@3.2.2 still passes `logger`.
     `log.newScope()` then throws *after* stream.close/abort/sink have been
     monkey-patched but *before* `const maConn` is initialized, so any later
     `stream.abort()` throws the TDZ ReferenceError, masking the real error.

  2. @multiformats/multiaddr@12.3.5 tags its instances with
     Symbol.for('@multiformats/js-multiaddr/multiaddr'), while 12.5.1/13.x use
     Symbol.for('@multiformats/multiaddr'). isMultiaddr() only checks the tag,
     so a Multiaddr built by the 12.3.5 copy is rejected by a >= 12.4 peer
     store. circuit-relay-v2's dial() merges the relay address into the peer
     store, so relayed dials fail with "Multiaddr was invalid".

  package.json pins @libp2p/utils@6.7.1 and dedupes @multiformats/multiaddr to
  12.5.1 to keep both in agreement. This test boots three real libp2p nodes
  (relay, destination, dialer) on loopback and dials the destination through
  the relay. It fails on the broken tree and passes on the fixed one.
*/

import { assert } from 'chai'
import { createLibp2p } from 'libp2p'
import { tcp } from '@libp2p/tcp'
import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { identify } from '@libp2p/identify'
import { circuitRelayServer, circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { multiaddr } from '@multiformats/multiaddr'

const KNOWN_ERRORS = [
  /Cannot access 'maConn' before initialization/,
  /Multiaddr was invalid/
]

// libp2p v2 has no public listen(); use the transport manager directly.
async function listen (node, addrs) {
  const transportManager = node.components?.components?.transportManager
  if (transportManager) return transportManager.listen(addrs)
  return node.listen(addrs)
}

async function makeNode (opts) {
  return createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0'] },
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    ...opts
  })
}

describe('#libp2p circuit relay dialing', function () {
  this.timeout(60000)

  let relay, dest, dialer, circuitAddr, relayAddr
  const unhandled = []
  const onUnhandledRejection = (err) => unhandled.push(err)

  before(async () => {
    process.on('unhandledRejection', onUnhandledRejection)

    relay = await makeNode({
      transports: [tcp()],
      services: { identify: identify(), relay: circuitRelayServer() }
    })
    await relay.start()
    relayAddr = relay.getMultiaddrs()[0]

    dest = await makeNode({
      transports: [tcp(), circuitRelayTransport({ discoverRelays: 0 })],
      services: { identify: identify() }
    })
    await dest.start()
    await dest.dial(relayAddr)
    await listen(dest, [multiaddr(`${relayAddr.toString()}/p2p-circuit`)])

    // Wait for the relay to grant the reservation: the destination then
    // advertises a relayed address of its own.
    for (let i = 0; i < 80 && !circuitAddr; i++) {
      circuitAddr = dest.getMultiaddrs().find(addr => addr.toString().includes('/p2p-circuit/'))
      if (!circuitAddr) await new Promise(resolve => setTimeout(resolve, 250))
    }

    dialer = await makeNode({
      transports: [tcp(), circuitRelayTransport({ discoverRelays: 0 })],
      services: { identify: identify() }
    })
    await dialer.start()
  })

  after(async () => {
    await dialer?.stop()
    await dest?.stop()
    await relay?.stop()
    process.removeListener('unhandledRejection', onUnhandledRejection)
  })

  // Without a pre-existing connection to the relay, circuit-relay-v2 merges the
  // relay's address into the peer store before opening the hop stream. This is
  // the path that threw "Multiaddr was invalid".
  it('should dial through a relay and merge the relay address into the peer store', async () => {
    assert.isDefined(circuitAddr, 'the destination never advertised a relayed address')
    const conn = await dialer.dial(circuitAddr)
    assert.isDefined(conn)
  })

  // With the relay connection already open, circuit-relay-v2 takes the
  // streamToMaConnection() path that used to throw the TDZ ReferenceError.
  it('should dial through a relay that is already connected', async () => {
    assert.isDefined(circuitAddr, 'the destination never advertised a relayed address')
    await dialer.dial(relayAddr)
    const conn = await dialer.dial(circuitAddr)
    assert.isDefined(conn)
  })

  it('should not raise the known errors as unhandled rejections', () => {
    const messages = unhandled.map(err => String(err && err.message))
    for (const message of messages) {
      for (const pattern of KNOWN_ERRORS) {
        assert.notMatch(message, pattern)
      }
    }
  })
})
