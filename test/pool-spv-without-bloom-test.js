/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

/*
 * Bitcoin ABC 0.34.5 turned bloom filters off by default: its nodes offer
 * no NODE_BLOOM, and disconnect a peer that sends them `filterload`,
 * `mempool` or a request for a filtered block. An SPV node with
 * requireBloom: false uses them anyway, taking whole blocks and every
 * relayed transaction. A bcash full node without bip37 answers as they do.
 */

const assert = require('bsert');
const crypto = require('crypto');
const FullNode = require('../lib/node/fullnode');
const SPVNode = require('../lib/node/spvnode');
const KeyRing = require('../lib/primitives/keyring');
const MTX = require('../lib/primitives/mtx');
const Coin = require('../lib/primitives/coin');
const Chain = require('../lib/blockchain/chain');
const Pool = require('../lib/net/pool');
const common = require('../lib/net/common');

describe('Pool SPV without bloom filters', function() {
  this.timeout(60000);

  const until = async (check, what) => {
    for (let i = 0; i < 200 && !check(); i++)
      await new Promise(r => setTimeout(r, 100));
    assert(check(), `Timed out: ${what}`);
  };

  let port, full, miner;

  beforeEach(async () => {
    port = 10000 + crypto.randomInt(0, 9000);
    full = new FullNode({
      network: 'regtest',
      memory: true,
      workers: false,
      bip37: false,
      listen: true,
      host: '127.0.0.1',
      port,
      httpPort: port + 1
    });
    miner = KeyRing.generate();
    await full.open();
    await full.connect();
    await full.rpc.call({method: 'generatetoaddress',
      params: [102, miner.getAddress().toString('regtest')]}, {});
  });

  afterEach(async () => {
    await full.close();
  });

  const spvNode = options => new SPVNode({
    network: 'regtest',
    memory: true,
    workers: false,
    only: [`127.0.0.1:${port}`],
    httpPort: port + 2,
    ...options
  });

  // Pay `to` from the coinbase at `height`, into the full node's mempool.
  const pay = async (height, to) => {
    const block = await full.chain.getBlock(await full.chain.getHash(height));
    const mtx = new MTX();
    mtx.addCoin(Coin.fromTX(block.txs[0], 0, height));
    mtx.addOutput(to.getAddress(), 1e8);
    mtx.addOutput(miner.getAddress(),
      block.txs[0].outputs[0].value - 1e8 - 1000);
    mtx.sign(miner);
    const tx = mtx.toTX();
    await full.sendTX(tx);
    return tx;
  };

  it('asks for relay unless told not to', () => {
    const options = extra => new Pool({
      network: 'regtest',
      chain: new Chain({network: 'regtest', spv: true, memory: true}),
      spv: true,
      ...extra
    }).options;
    const {BLOOM} = common.services;
    const without = options({requireBloom: false});
    assert.strictEqual(without.noRelay, false);
    assert.strictEqual(without.requiredServices & BLOOM, 0);
    assert.strictEqual(
      options({requireBloom: false, noRelay: true}).noRelay, true);
    // With bloom filters: no relay until the filter is loaded (BIP 37).
    const bloom = options({noRelay: false});
    assert.strictEqual(bloom.noRelay, true);
    assert.strictEqual(bloom.requiredServices & BLOOM, BLOOM);
  });

  it('does not use the node by default', async () => {
    const spv = spvNode({});
    let opened = 0;
    try {
      await spv.open();
      spv.pool.on('peer open', () => opened++);
      await spv.connect();
      spv.startSync();
      await new Promise(r => setTimeout(r, 2000));
      assert.strictEqual(opened, 0);
      assert.strictEqual(spv.chain.height, 0);
    } finally {
      await spv.close();
    }
  });

  it('syncs whole blocks and takes every transaction', async () => {
    const spv = spvNode({requireBloom: false});
    const watched = KeyRing.generate();
    const other = KeyRing.generate();
    const seen = new Set();
    try {
      await spv.open();
      spv.on('tx', tx => seen.add(tx.txid()));
      spv.pool.watchAddress(watched.getAddress());
      await spv.connect();
      spv.startSync();

      await until(() => spv.chain.height === 102, 'sync');
      const peer = spv.pool.peers.head();
      assert(peer && peer.handshake, 'no connection');

      // Relayed to it: no filter, so the one not for it too.
      const forUs = await pay(1, watched);
      const notForUs = await pay(2, other);
      await until(() => seen.has(forUs.txid()) && seen.has(notForUs.txid()),
        'relayed transactions');

      // Mined: the block whole, filtered here.
      await full.rpc.call({method: 'generatetoaddress',
        params: [1, miner.getAddress().toString('regtest')]}, {});
      await until(() => spv.chain.height === 103, 'new block');

      // Never `mempool`, `filterload` or a filtered request: the node
      // would have dropped it.
      assert.strictEqual(spv.pool.peers.head(), peer);
      assert(!peer.destroyed, 'the node dropped the peer');
    } finally {
      await spv.close();
    }
  });
});
