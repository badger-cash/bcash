/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

/*
 * An outbound peer must offer NODE_NETWORK unless the connection was opened
 * with requireNetwork: false, as Avalanche connections are: Bitcoin ABC
 * staking nodes often run without it, and they do not need to serve blocks
 * to take part in Avalanche.
 */

const assert = require('bsert');
const Peer = require('../lib/net/peer');
const NetAddress = require('../lib/net/netaddress');
const packets = require('../lib/net/packets');
const common = require('../lib/net/common');
const InvItem = require('../lib/primitives/invitem');

function version(services) {
  return packets.VersionPacket.fromOptions({
    version: common.PROTOCOL_VERSION,
    services,
    height: 0,
    agent: '/Bitcoin ABC:0.34.2(EB32.0)/',
    remote: new NetAddress(),
    local: new NetAddress(),
    nonce: Buffer.alloc(8, 1)
  });
}

function outbound(options) {
  const peer = Peer.fromOptions({
    network: 'regtest',
    hasNonce: () => false,
    ...options
  });
  peer.outbound = true;
  peer.send = () => {};
  return peer;
}

describe('Peer version', function() {
  it('drops an outbound peer without NODE_NETWORK by default', async () => {
    await assert.rejects(outbound().handleVersion(version(0)),
      /does not support network services/);
  });

  it('keeps it when the connection does not require NODE_NETWORK', async () => {
    const peer = outbound({requireNetwork: false});
    await peer.handleVersion(version(0));
    assert.strictEqual(peer.services, 0);
  });

  // Pool peers take the pool's options, which have no requireNetwork.
  it('drops it when the options do not mention NODE_NETWORK', async () => {
    const options = {...outbound().options, requireNetwork: undefined};
    const peer = new Peer(options);
    peer.outbound = true;
    peer.send = () => {};
    await assert.rejects(peer.handleVersion(version(0)),
      /does not support network services/);
  });

  it('keeps it when the pool clears requireNetwork on the peer', async () => {
    const peer = outbound();
    peer.requireNetwork = false;
    await peer.handleVersion(version(0));
  });

  it('still accepts an outbound peer with NODE_NETWORK', async () => {
    await outbound().handleVersion(version(common.services.NETWORK));
  });

  // Bitcoin ABC 0.34.5 turned bloom filters off by default.
  describe('SPV', function() {
    const {NETWORK, BLOOM} = common.services;
    const {BLOCK, FILTERED_BLOCK} = InvItem.types;

    it('drops a peer without NODE_BLOOM by default', async () => {
      await assert.rejects(outbound({spv: true}).handleVersion(
        version(NETWORK)), /does not support BIP37/);
    });

    it('keeps it when the pool does not require bloom filters', async () => {
      const peer = outbound({spv: true, requireBloom: false});
      await peer.handleVersion(version(NETWORK));
      // Whole blocks: such a node disconnects a peer asking for filtered.
      assert.strictEqual(peer.blockType(), BLOCK);
    });

    it('asks a peer offering bloom filters for filtered blocks', async () => {
      for (const requireBloom of [true, false]) {
        const peer = outbound({spv: true, requireBloom});
        await peer.handleVersion(version(NETWORK | BLOOM));
        assert.strictEqual(peer.blockType(), FILTERED_BLOCK);
      }
    });
  });
});
