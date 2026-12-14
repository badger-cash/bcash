/* eslint-env mocha */
/* eslint prefer-arrow-callback: "off" */

'use strict';

/*
 * An SPV pool without requireBloom uses peers serving no bloom filters as a
 * fallback: they take at most half its outbound slots, it dials peers
 * serving filters once they hold those, and a filtered range scan asks them
 * for whole blocks only when no peer serving filters is left to try.
 */

const assert = require('bsert');
const crypto = require('crypto');
const FullNode = require('../lib/node/fullnode');
const Chain = require('../lib/blockchain/chain');
const Pool = require('../lib/net/pool');
const NetAddress = require('../lib/net/netaddress');
const {BloomFilter} = require('bfilter');
const KeyRing = require('../lib/primitives/keyring');
const common = require('../lib/net/common');

const {NETWORK, BLOOM} = common.services;

const spvPool = options => new Pool({
  network: 'regtest',
  chain: new Chain({network: 'regtest', spv: true, memory: true}),
  spv: true,
  listen: false,
  ...options
});

let ids = 0;
const fakePeer = (services, extra = {}) => {
  const id = ++ids;
  return {
    id,
    hostname: () => `10.0.0.${id}:48444`,
    outbound: true,
    handshake: true,
    services,
    rtc: false,
    avalancheOutbound: false,
    destroyed: false,
    destroy() {
      this.destroyed = true;
    },
    ...extra
  };
};

describe('Pool without requireBloom: bloom peers first', function() {
  this.timeout(60000);

  describe('outbound slots', function() {
    it('drops a peer without filters past half the slots', async () => {
      const pool = spvPool({requireBloom: false, maxOutbound: 4});
      pool.peers.add(fakePeer(NETWORK));
      pool.peers.add(fakePeer(NETWORK));
      pool.peers.add(fakePeer(NETWORK | BLOOM));

      const third = fakePeer(NETWORK);
      await pool.handleOpen(third);
      assert(third.destroyed, 'a third peer without filters was kept');
    });

    it('counts neither avalanche nor filtering peers', () => {
      const pool = spvPool({requireBloom: false, maxOutbound: 4});
      pool.peers.add(fakePeer(NETWORK | BLOOM));
      pool.peers.add(fakePeer(0, {avalancheOutbound: true}));
      pool.peers.add(fakePeer(NETWORK));
      assert.strictEqual(pool.bloomlessOutbound(), 1);
      assert.strictEqual(pool.maxBloomless(), 2);
    });

    it('never applies with requireBloom', () => {
      const pool = spvPool({maxOutbound: 4});
      assert.strictEqual(pool.isBloomless(fakePeer(NETWORK)), false);
    });
  });

  describe('dialing', function() {
    const table = (pool) => {
      // Only these: regtest's seed is in the table from the start.
      pool.hosts.reset();
      const add = (host, services) => {
        const addr = NetAddress.fromHost(host, pool.network.port, pool.network);
        addr.services = services;
        addr.time = pool.network.now();
        pool.hosts.add(addr);
      };
      add('20.0.0.1', NETWORK);
      add('20.0.0.2', NETWORK);
      add('20.0.0.3', NETWORK);
      add('20.0.0.4', NETWORK | BLOOM);
    };

    it('picks an address with filters once the rest hold half', () => {
      const pool = spvPool({requireBloom: false, maxOutbound: 2});
      table(pool);
      pool.peers.add(fakePeer(NETWORK));
      for (let i = 0; i < 20; i++)
        assert.strictEqual(pool.getHost().host, '20.0.0.4');
    });

    it('picks any while there is room', () => {
      const pool = spvPool({requireBloom: false, maxOutbound: 2});
      table(pool);
      const seen = new Set();
      for (let i = 0; i < 200; i++)
        seen.add(pool.getHost().host);
      assert(seen.size > 1);
    });
  });

  describe('a filtered range scan', function() {
    // Full nodes on regtest, one with each setting, the same 20 blocks.
    let nodes = [];
    let paid = null;
    let payee = null;

    const fullNode = (bip37) => {
      const port = 10000 + crypto.randomInt(0, 9000);
      return new FullNode({
        network: 'regtest',
        memory: true,
        workers: false,
        bip37,
        listen: true,
        host: '127.0.0.1',
        port,
        httpPort: port + 1
      });
    };

    before(async () => {
      nodes = [fullNode(false), fullNode(true)];
      for (const node of nodes) {
        await node.open();
        await node.connect();
      }
      // The blocks mined on the first, and taken by the second.
      payee = KeyRing.generate();
      await nodes[0].rpc.call({method: 'generatetoaddress',
        params: [20, payee.getAddress().toString('regtest')]}, {});
      for (let h = 1; h <= 20; h++) {
        const block = await nodes[0].chain.getBlock(
          await nodes[0].chain.getHash(h));
        await nodes[1].chain.add(block);
      }
      const block = await nodes[0].chain.getBlock(
        await nodes[0].chain.getHash(7));
      paid = block.txs[0].txid();
    });

    after(async () => {
      for (const node of nodes)
        await node.close();
    });

    const scan = async (options, hosts) => {
      const pool = spvPool({only: hosts, ...options});
      await pool.chain.open();
      await pool.open();
      const headers = [];
      for (let h = 1; h <= 20; h++) {
        const block = await nodes[0].chain.getBlock(
          await nodes[0].chain.getHash(h));
        headers.push(block.toHeaders());
      }
      for (const header of headers)
        await pool.chain.add(header);

      let whole = 0;
      // Blocks asked for at once, request by request.
      const asked = [];
      const requestFull = pool.requestFullBlocks.bind(pool);
      pool.requestFullBlocks = (peer, hashes, timeout) => {
        whole += 1;
        asked.push(hashes.length);
        return requestFull(peer, hashes, timeout);
      };
      const requestMerkle = pool.requestMerkleBlocks.bind(pool);
      pool.requestMerkleBlocks = (peer, hashes, timeout) => {
        asked.push(hashes.length);
        return requestMerkle(peer, hashes, timeout);
      };

      const filter = BloomFilter.fromRate(1, 0.000001, BloomFilter.flags.NONE);
      filter.add(payee.getKeyHash());
      const matched = [];
      try {
        await pool.scanRange({start: 1, end: 20, filter}, (entry, block) => {
          for (const tx of block.txs)
            matched.push([entry.height, tx.txid()]);
        });
      } finally {
        await pool.close();
        await pool.chain.close();
      }
      return {matched, whole, asked};
    };

    const host = node => `127.0.0.1:${node.pool.options.port}`;

    it('fails with requireBloom when no peer serves filters', async () => {
      // Refused at the handshake.
      await assert.rejects(scan({}, [host(nodes[0])]));
    });

    it('takes whole blocks when no peer serves filters', async () => {
      const {matched, whole} = await scan({requireBloom: false},
        [host(nodes[0])]);
      assert(whole > 0, 'asked for no whole block');
      assert.strictEqual(matched.length, 20);
      assert(matched.some(([h, txid]) => h === 7 && txid === paid));
    });

    it('filters with a peer serving filters, the other unasked', async () => {
      const {matched, whole} = await scan({requireBloom: false},
        [host(nodes[0]), host(nodes[1])]);
      assert.strictEqual(whole, 0, 'asked for whole blocks');
      assert.strictEqual(matched.length, 20);
    });

    it('asks for many merkleblocks at once, but few whole blocks', async () => {
      const filtered = await scan({requireBloom: false}, [host(nodes[1])]);
      assert.deepStrictEqual(filtered.asked, [20]);
      const whole = await scan({requireBloom: false}, [host(nodes[0])]);
      assert.deepStrictEqual(whole.asked, [16, 4]);
    });
  });
});
