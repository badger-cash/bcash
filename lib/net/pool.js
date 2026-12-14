/*!
 * pool.js - peer management for bcoin
 * Copyright (c) 2014-2015, Fedor Indutny (MIT License)
 * Copyright (c) 2014-2017, Christopher Jeffrey (MIT License).
 * https://github.com/bcoin-org/bcoin
 */

'use strict';

const assert = require('bsert');
const EventEmitter = require('events');
const fs = require('bfile');
const {Lock} = require('bmutex');
const IP = require('binet');
const dns = require('bdns');
const tcp = require('btcp');
const {
  WebTransportServer,
  WTAddr,
  WTHosts,
  MAX_WTADDR,
  CERT_LIFETIME,
  connect: connectWebTransport
} = require('./webtransport');
const {StunServer} = require('./stun');
const {BlockWindow, WINDOW_BLOCKS, WINDOW_BYTES} = require('./blockwindow');
const {TXRelay} = require('./txrelay');
const {
  RTCRecord,
  RTCSignal,
  RTCRecords,
  RTCManager,
  MAX_RTCADDR
} = require('./rtc');
const UPNP = require('bupnp');
const socks = require('bsocks');
const List = require('blst');
const {BloomFilter, RollingFilter} = require('bfilter');
const {BufferMap, BufferSet} = require('buffer-map');
const util = require('../utils/util');
const common = require('./common');
const chainCommon = require('../blockchain/common');
const consensus = require('../protocol/consensus');
const Address = require('../primitives/address');
const BIP152 = require('./bip152');
const Network = require('../protocol/network');
const Peer = require('./peer');
const NetAddress = require('./netaddress');
const HostList = require('./hostlist');
const InvItem = require('../primitives/invitem');
const Block = require('../primitives/block');
const chainLayout = require('../blockchain/layout');
const MerkleBlock = require('../primitives/merkleblock');
const packets = require('./packets');
const PeerManager = require('../avalanche/peermanager');
const Processor = require('../avalanche/processor');
const ChainStakeVerifier = require('../avalanche/stakeverifier');
const SpvStakeVerifier = require('../avalanche/spvstakeverifier');
const VoteRecord = require('../avalanche/voterecord');
const {invTypes: avaInvTypes} = require('../avalanche/protocol');
const services = common.services;
const invTypes = InvItem.types;
const packetTypes = packets.types;
const scores = HostList.scores;
const {inspectSymbol} = require('../utils');

// Avalanche nodes dialed at each refill, every few seconds.
const MAX_AVALANCHE_DIALS = 8;

// Above the connected stake ratio that trimming keeps: proofs registered
// later grow the total, and trimmed to the ratio exactly, the next one
// dialed more again.
const AVALANCHE_TRIM_MARGIN = 0.05;

// A connection not a node yet is spared by the trim while its proof is
// being checked, and for this long after it opened (the time to say
// hello): the first trim, a minute after start, closed the biggest
// stakers' nodes while their proofs were still being checked, and as
// stake no node was trimmed, dialed them no more.
const AVALANCHE_TRIM_GRACE = 60 * 1000;

// Avalanche nodes an SPV node keeps once they hold the connected stake
// ratio: it takes their slots and serves nothing back. A vote counts from
// a node that is not one of an item's last 7 voters, and an item has at
// most MAX_INFLIGHT_POLL polls out: more nodes than 7 + that poll no
// faster.
const SPV_AVALANCHE_OUTBOUND = 7 + VoteRecord.MAX_INFLIGHT_POLL;
const AVALANCHE_DIAL_INTERVAL = 3000;

// Short of the stake it needs, a node dialed avalanche nodes every few
// seconds for as long as it was short: when the stake missing is out of
// reach (nodes down, IPv6 only, or refusing us), 74000 failed dials in 8
// hours. A round of dials that adds no connected stake doubles the wait
// before the next, up to this; new connected stake, or a change in all
// the stake known, sets it back.
const MAX_AVALANCHE_DIAL_INTERVAL = 5 * 60 * 1000;

// Tries at the DNS seeds for a job on connections of its own.
const DIRECT_HOSTS_RETRIES = 3;

// Hosts from the table a job on connections of its own may also try,
// after the configured nodes and the seeds.
const DIRECT_TABLE_HOSTS = 32;

// Blocks a range scan asks a peer for at once. The next are asked for only
// once these have all come, so each batch costs a round trip. Merkleblocks
// are small; whole blocks may be many megabytes each.
const SCAN_BATCH_FILTERED = 256;
const SCAN_BATCH_FULL = 16;

// Bitcoin ABC versions that answer a request for a filtered block with the
// whole block, for any but the tip: from D18952 (0.32.4) until D20485
// (0.33.11) fixed it.
const FULL_FOR_FILTERED =
  /\/Bitcoin ABC:0\.(32\.([4-9]|[1-9]\d)|33\.([0-9]|10))[(/]/;

// Rounds of asking the hosts for an anchor's headers before giving up.
const ANCHOR_ROUNDS = 3;

// Seconds before a page dials a WebTransport node or seed again. A page
// knows few, often one: a node down for a moment, or full, is tried again
// soon, not left for a minute.
const WT_REDIAL_INTERVAL = 10;

// Discouraged hosts kept, as Bitcoin ABC's rolling filter.
const MAX_DISCOURAGED = 50000;

// As Bitcoin ABC's: an outbound peer whose best block has less work than
// our tip has CHAIN_SYNC_TIMEOUT to announce one with as much, then one
// getblocks and HEADERS_RESPONSE_TIME to answer it, or it is dropped. The
// first MAX_PROTECTED_OUTBOUND peers to give us a new tip are kept.
// Seconds, and the check's interval in ms.
const CHAIN_SYNC_TIMEOUT = 20 * 60;
const HEADERS_RESPONSE_TIME = 2 * 60;
const MAX_PROTECTED_OUTBOUND = 4;
const CHAIN_SYNC_INTERVAL = 10000;
const MAX_CHAIN_SYNC_HOSTS = 1000;

// A getheaders whose tip we do not know, meeting our chain deeper than
// this, is from another chain: no reorg goes 1000 blocks deep, and
// avalanche finalizes blocks far nearer the tip. Bitcoin Cash's split
// from eCash testnet is some 485000 blocks back.
const OTHER_CHAIN_DEPTH = 1000;

// Avalanche nodes' addresses kept apart from the host list, and the peers
// counted as listing each.
const MAX_AVALANCHE_HOSTS = 2000;
const MAX_AVALANCHE_HOST_SOURCES = 64;

// Addresses an addr may carry (Bitcoin ABC's MAX_ADDR_TO_SEND).
const MAX_ADDR = 1000;

// Seconds before an avalanche address is dialed again.
const AVALANCHE_HOST_RETRY = 600;

/**
 * Pool
 * A pool of peers for handling all network activity.
 * @alias module:net.Pool
 * @extends EventEmitter
 */

class Pool extends EventEmitter {
  /**
   * Create a pool.
   * @constructor
   * @param {Object} options
   */

  constructor(options) {
    super();

    this.opened = false;
    this.options = new PoolOptions(options);

    this.network = this.options.network;
    this.logger = this.options.logger.context('net');

    // A page: every peer over WebTransport, by its certificate hashes.
    if (this.options.webTransport) {
      this.options.createSocket =
        (port, host) => this.dialWebTransport(port, host);
    }
    this.chain = this.options.chain;
    this.mempool = this.options.mempool;
    this.server = this.options.createServer();
    // The WebTransport listener, if given a port.
    this.wt = null;
    // The seed listener: WebTransport with a certificate for a domain.
    this.wtSeed = null;
    // The STUN server, for WebRTC peers finding their public address.
    this.stun = null;
    // WebTransport endpoints heard of in `wtaddr`.
    this.wtHosts = new WTHosts();
    // WebRTC, at a full node: the pages' records it knows and passes on,
    // the page that announced each key here, and the senders of the
    // signals it carried, by key (hex).
    this.rtcRecords = new RTCRecords();
    this.rtcPages = new Map();
    this.rtcSenders = new Map();
    // A page's newest whole blocks, to serve other pages, and any of them
    // still to fetch (after a reload), newest first.
    this.window = null;
    this.windowQueue = [];
    this.windowFilling = false;
    if (this.options.spv && this.options.windowBytes > 0) {
      this.window = new BlockWindow({
        blocks: this.options.windowBlocks,
        bytes: this.options.windowBytes
      });
      // Kept in the chain's database, across reloads.
      this.window.onremove = (hash) => {
        this.chain.db.db.del(chainLayout.w.encode(hash))
          .catch(err => this.emit('error', err));
      };
    }
    // A page that serves pages relays unconfirmed transactions too. Once
    // synced, it asks for every one, with a filter matching anything; its
    // own filter stays here, for its wallet.
    this.relay = this.window ? new TXRelay() : null;
    this.matchAll = new BloomFilter(8, 1, 0, BloomFilter.flags.NONE);
    this.matchAll.filter.fill(0xff);
    // WebRTC, at a page: its key and its connections to other pages.
    this.rtc = null;
    if (this.options.webRTC && this.options.webTransport) {
      this.rtc = new RTCManager(this, {
        RTCPeerConnection: this.options.webRTC,
        maxPeers: this.options.rtcMaxPeers,
        stunServers: this.options.stunServers || this.network.stunServers
      });
    }
    // Seeds by domain name, dialed with no hashes, as DNS seeds.
    this.wtDomainSeeds = [];
    this.wtLoading = null;
    this.nonces = this.options.nonces;

    this.locker = new Lock(true, BufferMap);
    this.connected = false;
    this.disconnecting = false;
    this.syncing = false;
    this.discovering = false;
    this.spvFilter = null;
    this.txFilter = null;
    this.blockMap = new BufferSet();

    // When avalanche nodes were last dialed; the wait before the next
    // round, the stake connected at the last, and the most stake known.
    this.lastAvalancheDials = 0;
    this.avalancheDialInterval = AVALANCHE_DIAL_INTERVAL;
    this.avalancheDialScore = -1;
    this.avalancheDialTotal = -1;

    // Hosts that misbehaved in avalanche, as Bitcoin ABC discourages
    // them: not dialed again, but kept in the host list.
    this.discouraged = new Set();

    // Avalanche nodes an SPV node let go past its few: not dialed again.
    this.trimmed = new Set();

    // Outbound peers dropped for a chain with less work than ours: not
    // dialed again. A Bitcoin Cash node on testnet passes the handshake,
    // and asks for our headers from the fork without end.
    this.oldChain = new Set();
    this.chainSyncTimer = null;

    // The chain sync state of hosts behind our tip, by hostname, kept
    // across their reconnects: those Bitcoin Cash nodes close on us every
    // few minutes, and we dial them again, and a fresh peer's time to
    // catch up would start over each time.
    this.chainSyncHosts = new Map();

    // Avalanche nodes we can dial, by hostname: {addr, sources, tried}.
    // Kept apart from the host list, which one peer's addr can fill
    // before another's getavaaddr answer comes: the nodes most peers list
    // are the most active staking nodes, dialed first.
    this.avalancheHosts = new Map();
    this.txMap = new BufferSet();
    this.compactBlocks = new BufferSet();
    this.invMap = new BufferMap();
    this.pendingFilter = null;
    this.pendingRefill = null;

    this.checkpoints = false;
    this.headerChain = new List();
    this.headerNext = null;
    this.headerTip = null;

    // Headers-first block download from every peer: header chain entries
    // not yet connected, blocks received ahead of the next one to connect,
    // and entries to request again after their peer went away.
    this.headerIndex = new BufferMap();
    this.blockBuffer = new BufferMap();
    this.headerRetry = [];
    this.headerLock = new Lock();
    this.blockSizes = [];

    this.peers = new PeerList();
    this.hosts = new HostList(this.options);
    this.knownGood = [];
    this.id = 0;

    if (this.options.spv) {
      this.spvFilter = BloomFilter.fromRate(
        20000, 0.001, BloomFilter.flags.ALL);
    }

    this.avalanche = null;
    this.avalancheTimers = [];

    if (this.options.avalanche)
      this.avalanche = this.createAvalanche();

    if (!this.options.mempool)
      this.txFilter = new RollingFilter(50000, 0.000001);

    // A chain anchored by hash gets its anchor headers from this pool's
    // peers when its database is first created.
    const anchor = this.chain.options.anchor;
    if (anchor && !anchor.headers && !anchor.getHeaders)
      anchor.getHeaders = trusted => this.fetchAnchor(trusted);

    this.init();
  }

  /**
   * Initialize the pool.
   * @private
   */

  init() {
    this.server.on('error', (err) => {
      this.emit('error', err);
    });

    if (this.avalanche) {
      this.chain.on('tip', (tip) => {
        this.avalanche.updatedBlockTip(tip).catch((err) => {
          this.emit('error', err);
        });
      });

      // A block we parked, or one with more work on a parked chain, is
      // polled too: no tip, it was never polled, and a block parked by a
      // policy the network does not share (real time targeting, after a
      // catch-up in which blocks came seconds apart) stopped the node for
      // good. Accepted by the stakers, it is unparked.
      for (const event of ['parked', 'candidate']) {
        this.chain.on(event, (entry) => {
          this.avalanche.reconcileBlock(entry).catch((err) => {
            this.emit('error', err);
          });
        });
      }

      // What blocks confirm, for our votes on transactions.
      if (!this.options.spv) {
        this.chain.on('connect', (entry, block) => {
          this.avalanche.blockConnected(block);
        });
        this.chain.on('disconnect', () => {
          this.avalanche.blockDisconnected();
        });
      }
    }

    this.server.on('connection', (socket) => {
      this.handleSocket(socket);
      this.emit('connection', socket);
    });

    this.server.on('listening', () => {
      const data = this.server.address();
      this.logger.info(
        'Pool server listening on %s (port=%d).',
        data.address, data.port);
      this.emit('listening', data);
    });

    this.chain.on('block', (block, entry) => {
      this.emit('block', block, entry);
    });

    this.chain.on('reset', () => {
      if (this.checkpoints)
        this.resetChain();
      this.forceSync();
    });

    // A block off our chain is no longer one to serve.
    if (this.window) {
      this.chain.on('disconnect', (entry) => {
        this.window.remove(entry.hash);
      });
    }

    this.chain.on('full', () => {
      this.sync();

      // Synced: any of the newest blocks not yet held whole.
      this.fillWindow();

      // Synced: every unconfirmed transaction, to relay.
      if (this.relay)
        this.sendFilterLoad();

      // Synced: what waits in our peers' mempools for our filter.
      if (this.options.spv && this.options.requestMempool) {
        for (let peer = this.peers.head(); peer; peer = peer.next) {
          if (peer.handshake && peer.spvFilterLoaded)
            peer.sendMempool();
        }
      }

      // Synced: ask for proofs now, rather than at the next periodic
      // round, minutes off. Asked during the sync, they were held back.
      if (this.avalanche && this.opened)
        this.avalanche.periodicNetworking();

      this.emit('full');
      this.logger.info('Chain is fully synced (height=%d).', this.chain.height);
    });

    this.chain.on('bad orphan', (err, id) => {
      this.handleBadOrphan('block', err, id);
    });

    if (this.mempool) {
      this.mempool.on('tx', (tx) => {
        this.emit('tx', tx);
      });

      this.mempool.on('bad orphan', (err, id) => {
        this.handleBadOrphan('tx', err, id);
      });
    }

    if (!this.options.selfish && !this.options.spv) {
      if (this.mempool) {
        this.mempool.on('tx', (tx) => {
          this.announceTX(tx);
        });
      }

      // Normally we would also broadcast
      // competing chains, but we want to
      // avoid getting banned if an evil
      // miner sends us an invalid competing
      // chain that we can't connect and
      // verify yet.
      this.chain.on('block', (block) => {
        if (!this.chain.synced)
          return;
        this.announceBlock(block);
      });
    }
  }

  /**
   * Open the pool, wait for the chain to load.
   * @returns {Promise}
   */

  async open() {
    assert(!this.opened, 'Pool is already open.');
    this.opened = true;

    this.logger.info('Pool loaded (maxpeers=%d).', this.options.maxOutbound);

    // Do not poll again what was finalized before a restart.
    if (this.avalanche)
      this.avalanche.finalizationTip = this.chain.getFinalizedTip();

    this.resetChain();

    if (this.window)
      await this.loadWindow();

    if (this.options.webTransport)
      await this.initWebTransport();
  }

  /**
   * A page's hosts: the WebTransport nodes it kept, then the seeds. Once,
   * and early enough for an anchored chain, which fetches its headers
   * while it opens, before the pool does.
   * @returns {Promise}
   */

  initWebTransport() {
    if (!this.wtLoading) {
      this.wtLoading = (async () => {
        await this.loadWTHosts();

        for (const seed of this.options.wtSeeds)
          this.addWTSeed(seed);
      })();
    }

    return this.wtLoading;
  }

  /**
   * Close and destroy the pool.
   * @method
   * @alias Pool#close
   * @returns {Promise}
   */

  async close() {
    assert(this.opened, 'Pool is not open.');
    this.opened = false;
    return this.disconnect();
  }

  /**
   * Reset header chain.
   */

  resetChain() {
    if (!this.options.checkpoints)
      return;

    this.clearHeaderChain();

    const tip = this.chain.tip;

    if (tip.height < this.network.lastCheckpoint) {
      this.checkpoints = true;
      this.headerTip = this.getNextTip(tip.height);
      this.headerChain.push(new HeaderEntry(tip.hash, tip.height));
      this.logger.info(
        'Initialized header chain to height %d (checkpoint=%h).',
        tip.height, this.headerTip.hash);
    }
  }

  /**
   * Drop the header chain and the blocks downloaded for it.
   * @private
   */

  clearHeaderChain() {
    this.checkpoints = false;
    this.headerTip = null;
    this.headerChain.reset();
    this.headerNext = null;
    this.headerIndex.clear();
    this.blockBuffer.clear();
    this.headerRetry = [];
  }

  /**
   * Fetch `count` headers ending at a trusted block, from peers alone. Asks
   * up to maxOutbound peers at once, each walking back from the trusted hash
   * through prevBlock with a bloom filter that matches nothing, so every
   * block comes back as a bare merkleblock header. A header is accepted only
   * if it hashes to the hash asked for. The first peer to finish the walk
   * wins; a peer that fails, or sends nothing for `timeout` ms, gives way to
   * the next host. With none left, the hosts are asked again, up to
   * ANCHOR_ROUNDS times, a moment apart: a chain cannot open without these,
   * and a page may have one host, whose first session can drop as it
   * opens. Works before the pool or chain is open.
   * @param {Object} trusted
   * @param {Number} trusted.height
   * @param {String} trusted.hash as displayed
   * @param {Number} trusted.count
   * @param {Number} [timeout=10000] per header, in ms
   * @returns {Promise} - Returns Buffer[], oldest first.
   */

  async fetchAnchor(trusted, timeout = 10000) {
    for (let round = 1; ; round++) {
      try {
        return await this.fetchAnchorRound(trusted, timeout);
      } catch (e) {
        if (round >= ANCHOR_ROUNDS)
          throw e;
        this.logger.info('Anchor headers: %s; asking again.', e.message);
        await new Promise(r => setTimeout(r, 1000 * round));
      }
    }
  }

  /**
   * One round of fetchAnchor: each host, until one serves.
   * @private
   */

  async fetchAnchorRound({height, hash, count}, timeout) {
    assert(this.options.spv, 'Anchors require SPV mode.');

    const addrs = await this.directHosts();

    if (addrs.length === 0)
      throw new Error('No peers to fetch the anchor headers from.');

    this.logger.info('Fetching anchor headers from %d host(s).', addrs.length);

    const walk = async (peer) => {
      await peer.open();
      peer.sendFilterLoad(
        BloomFilter.fromRate(1, 0.000001, BloomFilter.flags.NONE));

      const headers = [];
      let want = Buffer.from(hash, 'hex').reverse();

      while (headers.length < count) {
        const header = await this.requestHeader(peer, want, timeout);

        headers.unshift(header);
        // prevBlock: bytes 4 to 36 of the header.
        want = header.slice(4, 36);
      }

      return headers;
    };

    return new Promise((resolve, reject) => {
      const peers = new Set();
      let next = 0;
      let done = false;
      let lastError = null;

      const finish = () => {
        done = true;
        for (const peer of peers)
          peer.destroy();
        peers.clear();
      };

      const start = () => {
        if (done)
          return;

        if (next >= addrs.length) {
          if (peers.size === 0) {
            finish();
            reject(lastError || new Error('No peer served anchor headers.'));
          }
          return;
        }

        const peer = this.createDirectPeer();
        peers.add(peer);
        peer.connect(addrs[next++]);

        walk(peer).then((headers) => {
          if (done)
            return;
          this.logger.info('Anchor headers from %s.', peer.hostname());
          finish();
          resolve(headers);
        }, (err) => {
          lastError = err;
          peers.delete(peer);
          peer.destroy();
          this.logger.debug('Anchor headers: %s', err.message);
          start();
        });
      };

      for (let i = 0; i < Math.max(1, this.options.maxOutbound); i++)
        start();
    });
  }

  /**
   * Fetch the headers after a block, up to and including a stop block, from
   * one peer on a connection of its own: getheaders, 2000 at a time. Each
   * header must build on the one before, starting from `from`, and the
   * last must be `stop`; as `stop` is trusted, that proves them all.
   * @param {Hash} from - A block both sides know, as a checkpoint.
   * @param {Hash} stop - A block the caller trusts.
   * @param {Number} [timeout=20000] per batch, in ms
   * @returns {Promise} - Returns Hash[], after `from`, ending with `stop`.
   */

  async fetchHeaders(from, stop, timeout = 20000) {
    assert(Buffer.isBuffer(from) && Buffer.isBuffer(stop));

    const addrs = await this.directHosts();

    if (addrs.length === 0)
      throw new Error('No peers to fetch headers from.');

    let lastError = null;

    for (const addr of addrs) {
      const peer = this.createDirectPeer();
      try {
        peer.connect(addr);
        await peer.open();
        return await this.walkHeaders(peer, from, stop, timeout);
      } catch (e) {
        lastError = e;
        this.logger.debug('Headers from %s: %s', addr.hostname, e.message);
      } finally {
        peer.destroy();
      }
    }

    throw lastError || new Error('No peer served the headers.');
  }

  /**
   * Walk headers forward from one block to another on a peer.
   * @private
   * @param {Peer} peer
   * @param {Hash} from
   * @param {Hash} stop
   * @param {Number} timeout
   * @returns {Promise} - Returns Hash[].
   */

  async walkHeaders(peer, from, stop, timeout) {
    const hashes = [];
    let last = from;

    while (!last.equals(stop)) {
      const headers = await new Promise((resolve, reject) => {
        let timer = null;
        const onPacket = (packet) => {
          if (packet.cmd !== 'headers')
            return;
          clearTimeout(timer);
          peer.removeListener('packet', onPacket);
          resolve(packet.items);
        };
        timer = setTimeout(() => {
          peer.removeListener('packet', onPacket);
          reject(new Error('Timed out waiting for headers.'));
        }, timeout);
        peer.on('packet', onPacket);
        peer.sendGetHeaders([last], stop);
      });

      if (headers.length === 0)
        throw new Error('Peer sent no headers before the stop block.');

      for (const header of headers) {
        if (!header.prevBlock.equals(last))
          throw new Error('Peer sent headers that do not link.');
        last = header.hash();
        hashes.push(last);
        if (last.equals(stop))
          break;
      }
    }

    return hashes;
  }

  /**
   * A peer for a job on a connection of its own, outside the pool's peer
   * list. Its version nonce is not registered with the pool, which only
   * releases nonces of its own peers: a registered one would stay held and
   * keep the pool from connecting to that host afterwards.
   * @private
   * @returns {Peer}
   */

  createDirectPeer() {
    const options = Object.create(this.options);
    options.createNonce = () => common.nonce();
    const peer = new Peer(options);
    peer.on('error', () => {});
    return peer;
  }

  /**
   * Hosts for a job on connections of its own, outside the pool's peer
   * list: the configured nodes, or, with none, the DNS seeds' answers.
   * Each host once, in that order: seeds often answer with the same
   * hosts, and a node may be listed twice.
   * @private
   * @returns {Promise} - Returns NetAddress[].
   */

  async directHosts() {
    // A page: the WebTransport nodes it knows, then the seeds.
    if (this.options.webTransport) {
      await this.initWebTransport();
      return [
        ...this.wtHosts.toArray().map(entry => entry.addr),
        ...this.wtDomainSeeds.map(seed => seed.addr)
      ];
    }

    const hosts = this.hosts;
    const resolve = async targets =>
      (await Promise.all(targets.map(t => hosts.populate(t)))).flat();

    const addrs = [...hosts.nodes, ...await resolve(hosts.dnsNodes)];

    // A seed lookup can come back empty for a moment, which once stopped
    // an anchored chain from opening: try again, waiting longer each time.
    for (let i = 0; addrs.length === 0 && i < DIRECT_HOSTS_RETRIES; i++) {
      if (i > 0)
        await new Promise(r => setTimeout(r, 2000 * 2 ** (i - 1)));
      addrs.push(...await resolve(hosts.dnsSeeds));
    }

    // Then the table, as the seeds may name few hosts, none serving what a
    // job needs: not with `only`, which names the hosts to use.
    if (this.options.discover) {
      for (const addr of hosts.getDirectHosts(DIRECT_TABLE_HOSTS)) {
        if (this.options.onion || !addr.isOnion())
          addrs.push(addr);
      }
    }

    const seen = new Set();

    return addrs.filter((addr) => {
      if (seen.has(addr.hostname))
        return false;
      seen.add(addr.hostname);
      return true;
    });
  }

  /**
   * Scan a range of the chain for the transactions a bloom filter matches,
   * without moving the chain's tip: the headers from `start` to `end` must
   * already be in the chain. Asks up to `peers` peers at once, each on a
   * connection of its own with `filter` loaded and `batch` blocks in
   * flight, and a height a failed or silent peer was holding goes back on
   * the queue. Each merkleblock must hash to the chain's block at its
   * height and its partial tree to that header's merkle root, so a peer
   * can withhold transactions but not alter them or the block.
   *
   * Blocks reach `iter` strictly in height order. Because the range is
   * split across connections, a filter updated by one peer's matches would
   * not reach the others, so the filter must not update itself: it needs
   * BloomFilter.flags.NONE, and to match spends of watched outputs it has
   * to hold what those spends push (a public key, say).
   *
   * With `full`, whole blocks are fetched instead, from peers that serve
   * the full chain (NODE_NETWORK), and no filter is used: each block must
   * hash to the chain's block at its height and its transactions to that
   * header's merkle root, so nothing in it can be withheld. How many a
   * peer is asked for at once follows the blocks' size, and asking stops
   * while finished blocks not yet handed to `iter` exceed `maxBytes`, so
   * memory stays bounded however large blocks are.
   * @param {Object} options
   * @param {Number} options.start first height
   * @param {Number} options.end last height
   * @param {BloomFilter} [options.filter] required unless `full`
   * @param {Boolean} [options.full=false] fetch whole blocks
   * @param {Number} [options.maxBytes=64 MiB] `full` only: bound on block
   * bytes held, in flight or awaiting delivery
   * @param {Number} [options.peers=maxOutbound]
   * @param {Number} [options.batch] most blocks in flight per peer: by
   * default 256 as merkleblocks, 16 as whole blocks
   * @param {Number} [options.timeout=20000] per block, in ms
   * @param {Function} iter - async (entry, block): a MerkleBlock whose txs
   * are the matched transactions, or with `full` the whole Block.
   * @returns {Promise}
   */

  async scanRange(options, iter) {
    const {filter} = options;
    let {start, end} = options;
    const full = Boolean(options.full);
    const peers = options.peers || this.options.maxOutbound;
    const timeout = options.timeout || 20000;
    const maxBytes = options.maxBytes || 64 * 1024 * 1024;

    assert(this.options.spv, 'Range scans require SPV mode.');
    if (!full) {
      assert(filter instanceof BloomFilter, 'Range scans need a bloom filter.');
      assert(filter.update === BloomFilter.flags.NONE,
        'Range scans need a filter that does not update itself.');
    }
    // The blocks to ask for: given, as {height, hash} of blocks the caller
    // has verified (below an anchor, say), or from the chain's own headers.
    let entries = options.entries || null;

    if (entries) {
      assert(Array.isArray(entries) && entries.length > 0,
        'Range scans need blocks to scan.');
      start = entries[0].height;
      end = entries[entries.length - 1].height;
    } else {
      assert((start >>> 0) === start && (end >>> 0) === end && start <= end,
        'Range scans need a start and end height.');

      entries = [];
      for (let height = start; height <= end; height++) {
        const entry = await this.chain.getEntryByHeight(height);
        if (!entry)
          throw new Error(`No header at height ${height} to scan.`);
        entries.push(entry);
      }
    }

    const addrs = await this.directHosts();

    if (addrs.length === 0)
      throw new Error('No peers to scan from.');

    this.logger.info('Scanning blocks %d to %d from up to %d peer(s).',
      start, end, peers);

    const queue = entries.map((_, i) => i);
    const results = new Map();
    let delivered = 0;
    // Full blocks: bytes awaiting delivery, and the size blocks run at,
    // so a peer is asked for no more than its share of maxBytes. Starts at
    // one block, as nothing is known of their size.
    let buffered = 0;
    let blockSize = maxBytes;
    const share = (whole) => {
      const batch = options.batch
        || (whole ? SCAN_BATCH_FULL : SCAN_BATCH_FILTERED);
      return full
        ? Math.max(1, Math.min(batch, Math.floor(maxBytes / peers / blockSize)))
        : batch;
    };
    let host = 0;
    let delivering = Promise.resolve();
    let done = false;
    let lastError = null;
    const live = new Set();
    // Without requireBloom, hosts serving no bloom filters, for a filtered
    // scan to fall back on: whole blocks, filtered here, once no host
    // serving filters is left to try.
    const bloomless = [];
    const wholeFor = new Set();
    // Peers with nothing to take wait here while others have blocks in
    // flight, in case those come back on the queue.
    let idle = [];
    const wake = () => {
      const waiting = idle;
      idle = [];
      for (const fn of waiting)
        fn();
    };

    return new Promise((resolve, reject) => {
      const finish = (err) => {
        if (done)
          return;
        done = true;
        wake();
        for (const peer of live)
          peer.destroy();
        live.clear();
        if (err)
          reject(err);
        else
          resolve();
      };

      // Hand finished blocks to iter, in order.
      const deliver = () => {
        delivering = delivering.then(async () => {
          while (!done && results.has(delivered)) {
            const block = results.get(delivered);
            results.delete(delivered);
            if (full)
              buffered -= block.getSize();
            await iter(entries[delivered], full ? block.toBlock() : block);
            delivered += 1;
            wake();
          }
          if (delivered === entries.length)
            finish();
        }).catch(finish);
      };

      const work = async (peer) => {
        await peer.open();
        const whole = full || wholeFor.has(peer);
        if (whole) {
          if (!(peer.services & services.NETWORK))
            throw new Error(
              `${peer.hostname()} does not serve the full chain.`);
        } else {
          if (!this.options.requireBloom
              && !(peer.services & services.BLOOM)) {
            bloomless.push(peer.address);
          }
          // Known before asking: a peer without filters, or one sending
          // whole blocks for filtered ones.
          if (!(peer.services & services.BLOOM))
            throw new Error(`${peer.hostname()} does not serve filters.`);
          if (FULL_FOR_FILTERED.test(peer.agent))
            throw new Error(`${peer.hostname()} (${peer.agent}) sends`
              + ' full blocks for filtered ones.');
          peer.sendFilterLoad(filter);
        }

        while (!done) {
          let jobs = null;
          if (full && buffered >= maxBytes) {
            // Over the cap, only the block delivery waits on, should a
            // failed request have put it back: without it nothing drains.
            const next = queue.indexOf(delivered);
            if (next !== -1)
              jobs = queue.splice(next, 1);
          } else if (queue.length > 0) {
            jobs = queue.splice(0, share(whole));
          }
          if (!jobs) {
            await new Promise(r => idle.push(r));
            continue;
          }
          try {
            const hashes = jobs.map(i => entries[i].hash);
            const blocks = whole
              ? await this.requestFullBlocks(peer, hashes, timeout)
              : await this.requestMerkleBlocks(peer, hashes, timeout);
            for (let j = 0; j < jobs.length; j++) {
              // A whole block for a filtered scan: filtered here, as the
              // peer would have.
              if (!full && whole) {
                const block = blocks[j].toBlock();
                const merkle = MerkleBlock.fromBlock(block, filter);
                const matches = new BufferSet(merkle.getTree().matches);
                merkle.txs = block.txs.filter(tx => matches.has(tx.hash()));
                blocks[j] = merkle;
              }
              results.set(jobs[j], blocks[j]);
              if (full) {
                const size = blocks[j].getSize();
                buffered += size;
                blockSize = blockSize === maxBytes
                  ? size
                  : (blockSize * 7 + size) / 8;
              }
            }
            deliver();
          } catch (e) {
            queue.unshift(...jobs);
            wake();
            throw e;
          }
        }
      };

      let startPeer = null;

      const run = (peer, addr) => {
        live.add(peer);
        peer.connect(addr);

        work(peer).then(() => {
          live.delete(peer);
          peer.destroy();
        }, (err) => {
          lastError = err;
          live.delete(peer);
          peer.destroy();
          this.logger.debug('Scan: %s', err.message);
          startPeer();
        });
      };

      startPeer = () => {
        if (done)
          return;

        if (host < addrs.length) {
          run(this.createDirectPeer(), addrs[host++]);
          return;
        }

        // Every host tried and none filtering for us: those serving no
        // filters, for whole blocks, as many at once as the scan takes.
        const filtering = [...live].some(peer => !wholeFor.has(peer));
        if (!filtering && bloomless.length > 0) {
          if (wholeFor.size === 0)
            this.logger.info('Scanning whole blocks: no peer serves filters.');
          while (bloomless.length > 0 && live.size < Math.max(1, peers)) {
            const peer = this.createDirectPeer();
            wholeFor.add(peer);
            run(peer, bloomless.shift());
          }
          return;
        }

        if (live.size === 0)
          finish(lastError || new Error('No peer could serve the scan.'));
      };

      for (let i = 0; i < Math.max(1, peers); i++)
        startPeer();
    });
  }

  /**
   * Ask a peer for blocks as merkleblocks and resolve with them, in the
   * order asked, each with its matched transactions in `txs`. Each must
   * hash to the hash asked for and its partial tree must verify.
   * @private
   * @param {Peer} peer
   * @param {Hash[]} hashes
   * @param {Number} timeout per block, in ms
   * @returns {Promise} - Returns MerkleBlock[].
   */

  requestMerkleBlocks(peer, hashes, timeout) {
    return new Promise((resolve, reject) => {
      const blocks = [];
      let current = null;
      let matches = null;
      let timer = null;
      let onPacket = null;
      let onClose = null;

      const cleanup = () => {
        clearTimeout(timer);
        peer.removeListener('packet', onPacket);
        peer.removeListener('close', onClose);
      };

      const fail = (err) => {
        cleanup();
        reject(err);
      };

      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          fail(new Error(`${peer.hostname()} stalled on a scan.`));
        }, timeout);
      };

      const complete = () => {
        blocks.push(current);
        current = null;
        matches = null;
        if (blocks.length === hashes.length) {
          cleanup();
          resolve(blocks);
          return;
        }
        arm();
      };

      onPacket = (packet) => {
        if (packet.type === packetTypes.MERKLEBLOCK) {
          const block = packet.block;
          if (current || !block.hash().equals(hashes[blocks.length])) {
            fail(new Error(`${peer.hostname()} sent an unexpected block.`));
            return;
          }
          if (!block.verify()) {
            fail(new Error(`${peer.hostname()} sent an invalid merkleblock.`));
            return;
          }
          current = block;
          matches = new BufferSet(block.getTree().matches);
          if (matches.size === 0)
            complete();
          return;
        }

        if (packet.type === packetTypes.TX && current) {
          const hash = packet.tx.hash();
          if (!matches.has(hash))
            return;
          matches.delete(hash);
          current.txs.push(packet.tx);
          if (matches.size === 0)
            complete();
          return;
        }

        // A full block for a filtered request (Bitcoin ABC 0.33 does this)
        // costs the whole block's bandwidth; leave the range to others.
        if (packet.type === packetTypes.BLOCK) {
          fail(new Error(`${peer.hostname()} sent full blocks for a scan.`));
          return;
        }

        if (packet.type === packetTypes.NOTFOUND)
          fail(new Error(`${peer.hostname()} does not have a scanned block.`));
      };

      onClose = () => {
        fail(new Error(`${peer.hostname()} disconnected.`));
      };

      peer.on('packet', onPacket);
      peer.once('close', onClose);
      arm();
      peer.getBlock(hashes);
    });
  }

  /**
   * Bring the chain's headers up to a peer's tip with getheaders alone - up
   * to 2000 headers a round trip, no block contents and no filter - each
   * added through Chain#add, so work, difficulty and linkage are checked as
   * usual. For an SPV chain whose blocks are fetched another way, such as
   * scanRange with `full`, where the SPV sync's merkleblocks would be one
   * request per few blocks for nothing but their headers. Uses a peer of
   * its own, trying the next host if one fails or stalls, and works before
   * the pool connects.
   * @param {Object} [options]
   * @param {Number} [options.timeout=30000] per request, in ms
   * @returns {Promise} - Returns the chain's tip entry.
   */

  async syncHeaders(options = {}) {
    const timeout = options.timeout || 30000;
    assert(this.options.spv, 'Header sync is for SPV chains.');

    const addrs = await this.directHosts();
    let lastError = new Error('No peers to sync headers from.');

    for (const addr of addrs) {
      const peer = this.createDirectPeer();
      try {
        peer.connect(addr);
        await peer.open();
        for (;;) {
          const locator = await this.chain.getLocator();
          const headers = await this.requestHeaders(peer, locator, timeout);
          for (const header of headers) {
            if (!await this.chain.add(header, chainCommon.flags.VERIFY_POW)) {
              throw new Error(
                `${peer.hostname()} sent headers that do not connect.`);
            }
          }
          if (headers.length < 2000)
            return this.chain.tip;
        }
      } catch (e) {
        lastError = e;
        this.logger.debug('Header sync: %s', e.message);
      } finally {
        peer.destroy();
      }
    }

    throw lastError;
  }

  /**
   * Send getheaders and resolve with the headers the peer answers.
   * @private
   * @param {Peer} peer
   * @param {Hash[]} locator
   * @param {Number} timeout in ms
   * @returns {Promise} - Returns Headers[].
   */

  requestHeaders(peer, locator, timeout) {
    return new Promise((resolve, reject) => {
      let timer = null;
      let onPacket = null;
      let onClose = null;

      const cleanup = () => {
        clearTimeout(timer);
        peer.removeListener('packet', onPacket);
        peer.removeListener('close', onClose);
      };

      timer = setTimeout(() => {
        cleanup();
        reject(new Error(
          `${peer.hostname()} sent no headers in ${timeout} ms.`));
      }, timeout);

      onPacket = (packet) => {
        if (packet.type === packetTypes.HEADERS) {
          cleanup();
          resolve(packet.items);
        }
      };

      onClose = () => {
        cleanup();
        reject(new Error(`${peer.hostname()} disconnected.`));
      };

      peer.on('packet', onPacket);
      peer.once('close', onClose);
      peer.sendGetHeaders(locator);
    });
  }

  /**
   * Ask a peer for whole blocks and resolve with them, in the order asked.
   * Each must hash to the hash asked for and its transactions to its
   * header's merkle root, so none can be left out or added.
   * @private
   * @param {Peer} peer
   * @param {Hash[]} hashes
   * @param {Number} timeout per block, in ms
   * @returns {Promise} - Returns MemBlock[], each its serialization.
   */

  requestFullBlocks(peer, hashes, timeout) {
    return new Promise((resolve, reject) => {
      const blocks = [];
      let timer = null;
      let onPacket = null;
      let onClose = null;

      const cleanup = () => {
        clearTimeout(timer);
        peer.removeListener('packet', onPacket);
        peer.removeListener('close', onClose);
      };

      const fail = (err) => {
        cleanup();
        reject(err);
      };

      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          fail(new Error(`${peer.hostname()} stalled on a scan.`));
        }, timeout);
      };

      onPacket = (packet) => {
        if (packet.type === packetTypes.BLOCK) {
          // Off the wire it is a MemBlock: its serialization, the header
          // parsed. That is what is kept until delivery, a parsed block
          // being many times its size in memory.
          const raw = packet.block;
          if (!raw.hash().equals(hashes[blocks.length])) {
            fail(new Error(`${peer.hostname()} sent an unexpected block.`));
            return;
          }
          // All its transactions, and only those: they must build the
          // header's merkle root. What else makes it valid is the chain's
          // business, here as in the rest of SPV.
          const root = raw.createMerkleRoot();
          if (!root || !root.equals(raw.merkleRoot)) {
            fail(new Error(
              `${peer.hostname()} sent a block short of its merkle root.`));
            return;
          }
          blocks.push(raw);
          if (blocks.length === hashes.length) {
            cleanup();
            resolve(blocks);
            return;
          }
          arm();
          return;
        }

        if (packet.type === packetTypes.NOTFOUND)
          fail(new Error(`${peer.hostname()} does not have a scanned block.`));
      };

      onClose = () => {
        fail(new Error(`${peer.hostname()} disconnected.`));
      };

      peer.on('packet', onPacket);
      peer.once('close', onClose);
      arm();
      peer.getItems(invTypes.BLOCK, hashes);
    });
  }

  /**
   * Ask a peer for one block as a merkleblock and resolve with its header,
   * once the peer sends a block that hashes to `hash`.
   * @private
   * @param {Peer} peer
   * @param {Hash} hash
   * @param {Number} timeout in ms
   * @returns {Promise} - Returns Buffer.
   */

  requestHeader(peer, hash, timeout) {
    return new Promise((resolve, reject) => {
      let timer = null;
      let onPacket = null;
      let onClose = null;

      const cleanup = () => {
        clearTimeout(timer);
        peer.removeListener('packet', onPacket);
        peer.removeListener('close', onClose);
      };

      timer = setTimeout(() => {
        cleanup();
        reject(new Error(
          `No header from ${peer.hostname()} in ${timeout} ms.`));
      }, timeout);

      // Some peers (Bitcoin ABC 0.33) answer a filtered request with the
      // full block; its header is as good, once it hashes to `hash`.
      onPacket = (packet) => {
        if ((packet.type === packetTypes.MERKLEBLOCK
            || packet.type === packetTypes.BLOCK)
            && packet.block.hash().equals(hash)) {
          cleanup();
          resolve(packet.block.toHead());
        }
      };

      onClose = () => {
        cleanup();
        reject(new Error(`${peer.hostname()} disconnected.`));
      };

      peer.on('packet', onPacket);
      peer.once('close', onClose);
      peer.getBlock([hash]);
    });
  }

  /**
   * Connect to the network.
   * @method
   * @returns {Promise}
   */

  async connect() {
    const unlock = await this.locker.lock();
    try {
      return await this._connect();
    } finally {
      unlock();
    }
  }

  /**
   * Connect to the network (no lock).
   * @method
   * @returns {Promise}
   */

  async _connect() {
    assert(this.opened, 'Pool is not opened.');

    if (this.connected)
      return;

    await this.hosts.open();
    this.restoreKnownGood();

    // As Bitcoin ABC's -persistavapeers: the peers of the last run. An SPV
    // node fetches their coins, so not waited for.
    if (this.avalanche && this.options.avaPeersFile) {
      this.loadAvalanchePeers().catch((err) => {
        this.emit('error', err);
      });
    }

    await this.discoverGateway();
    await this.discoverExternal();
    await this.discoverSeeds();

    this.fillOutbound();

    await this.listen();

    this.startTimer();

    if (this.rtc)
      this.rtc.start();

    this.connected = true;
  }

  /**
   * Disconnect from the network.
   * @method
   * @returns {Promise}
   */

  async disconnect() {
    const unlock = await this.locker.lock();
    try {
      return await this._disconnect();
    } finally {
      unlock();
    }
  }

  /**
   * Disconnect from the network.
   * @method
   * @returns {Promise}
   */

  async _disconnect() {
    for (const item of this.invMap.values())
      item.resolve();

    if (!this.connected)
      return;

    this.disconnecting = true;

    if (this.rtc)
      this.rtc.stop();

    this.peers.destroy();

    this.blockMap.clear();
    this.txMap.clear();

    if (this.pendingFilter != null) {
      clearTimeout(this.pendingFilter);
      this.pendingFilter = null;
    }

    if (this.pendingRefill != null) {
      clearTimeout(this.pendingRefill);
      this.pendingRefill = null;
    }

    this.clearHeaderChain();

    this.stopTimer();

    if (this.avalanche && this.options.avaPeersFile)
      await this.dumpAvalanchePeers();

    await this.hosts.close();

    await this.unlisten();

    this.disconnecting = false;
    this.syncing = false;
    this.connected = false;
  }

  /**
   * Start listening on a server socket.
   * @method
   * @private
   * @returns {Promise}
   */

  async listen() {
    assert(this.server);
    assert(!this.connected, 'Already listening.');

    await this.listenWebTransport();
    await this.listenStun();

    if (!this.options.listen)
      return;

    this.server.maxConnections = this.options.maxInbound;

    await this.server.listen(this.options.port, this.options.host);
  }

  /**
   * Take P2P over WebTransport, for browsers, if given a port: its
   * sessions are inbound peers, as TCP's.
   * @private
   * @returns {Promise}
   */

  async listenWebTransport() {
    if (this.options.spv)
      return;

    await this.listenWebTransportSeed();

    if (!this.options.wtPort)
      return;

    if (!this.wt) {
      const {wtHost, publicHost} = this.options;
      this.wt = this.options.wtServer || new WebTransportServer({
        host: wtHost || (publicHost !== '0.0.0.0' ? publicHost : null)
      });

      this.wt.on('connection', socket => this.handleSocket(socket));
      this.wt.on('error', err => this.emit('error', err));
      this.wt.on('rotate', () => {
        this.logger.info('WebTransport certificate rotated: %s.',
          this.wt.getHashes().map(h => h.hash).join(', '));
        this.announceWTAddr();
      });
    }

    await this.wt.listen(this.options.wtPort,
      this.options.wtHost || this.options.host);

    this.logger.info('WebTransport listening on %s (port=%d, hashes=%s).',
      this.options.wtHost || this.options.host, this.options.wtPort,
      this.wt.getHashes().map(h => h.hash).join(', '));
  }

  /**
   * Answer STUN Binding requests, if given a port, so WebRTC peers can
   * learn the address their traffic comes from.
   * @private
   * @returns {Promise}
   */

  async listenStun() {
    if (this.options.spv || !this.options.stunPort)
      return;

    if (!this.stun) {
      this.stun = new StunServer();
      this.stun.on('error', err => this.emit('error', err));
    }

    const host = this.options.stunHost || this.options.host;

    await this.stun.listen(this.options.stunPort, host);

    this.logger.info('STUN listening on %s (port=%d).',
      host, this.options.stunPort);
  }

  /**
   * Listen as a WebTransport seed: a port serving the certificate for the
   * node's domain, which a page dials by name with no hashes, to ask for
   * the endpoints this node knows.
   * @returns {Promise}
   */

  async listenWebTransportSeed() {
    const {wtSeedPort, wtSeedCert, wtSeedKey} = this.options;

    if (!wtSeedPort)
      return;

    if (!this.wtSeed) {
      this.wtSeed = new WebTransportServer({
        certificate: async () => ({
          cert: await fs.readFile(wtSeedCert, 'utf8'),
          privKey: await fs.readFile(wtSeedKey, 'utf8')
        })
      });

      this.wtSeed.on('connection', socket => this.handleSocket(socket));
      this.wtSeed.on('error', err => this.emit('error', err));
      this.wtSeed.on('reload', () => {
        this.logger.info('WebTransport seed certificate reloaded.');
      });
    }

    await this.wtSeed.listen(wtSeedPort,
      this.options.wtHost || this.options.host);

    this.logger.info('WebTransport seed listening on %s (port=%d).',
      this.options.wtHost || this.options.host, wtSeedPort);
  }

  /**
   * Stop listening on server socket.
   * @method
   * @private
   * @returns {Promise}
   */

  async unlisten() {
    assert(this.server);
    assert(this.connected, 'Not listening.');

    if (this.wt)
      await this.wt.close();

    if (this.wtSeed)
      await this.wtSeed.close();

    if (this.stun)
      await this.stun.close();

    if (!this.options.listen)
      return;

    await this.server.close();
  }

  /**
   * Register the avalanche peers saved at the last stop, if any.
   * @private
   * @returns {Promise}
   */

  async loadAvalanchePeers() {
    const file = this.options.avaPeersFile;

    let data;
    try {
      data = await fs.readFile(file);
    } catch (e) {
      if (e.code === 'ENOENT')
        return;
      throw e;
    }

    const count = await this.avalanche.loadPeers(data);

    this.logger.info('Loaded %d avalanche peers from %s.', count, file);
  }

  /**
   * Save the avalanche peers, as Bitcoin ABC does at its stop: to a new
   * file, then over the old.
   * @private
   * @returns {Promise}
   */

  async dumpAvalanchePeers() {
    const file = this.options.avaPeersFile;
    const tmp = file + '.new';

    try {
      await fs.writeFile(tmp, this.avalanche.peerManager.dumpPeers());
      await fs.rename(tmp, file);
    } catch (e) {
      this.logger.warning('Failed to save the avalanche peers: %s.',
        e.message);
    }
  }

  /**
   * Start discovery timer.
   * @private
   */

  startTimer() {
    assert(this.timer == null, 'Timer already started.');
    this.timer = setInterval(() => this.discover(), Pool.DISCOVERY_INTERVAL);

    if (!this.options.spv) {
      this.chainSyncTimer = setInterval(() => {
        this.checkChainSync().catch(e => this.emit('error', e));
      }, CHAIN_SYNC_INTERVAL);
    }

    if (this.avalanche)
      this.startAvalancheTimers();
  }

  /**
   * Stop discovery timer.
   * @private
   */

  stopTimer() {
    assert(this.timer != null, 'Timer already stopped.');
    clearInterval(this.timer);
    this.timer = null;

    if (this.chainSyncTimer != null) {
      clearInterval(this.chainSyncTimer);
      this.chainSyncTimer = null;
    }

    for (const timer of this.avalancheTimers)
      clearTimeout(timer);

    this.avalancheTimers = [];
  }

  /**
   * Rediscover seeds and internet gateway.
   * Attempt to add port mapping once again.
   * @returns {Promise}
   */

  async discover() {
    if (this.discovering)
      return;

    try {
      this.discovering = true;
      await this.discoverGateway();
      await this.discoverSeeds(true);
    } finally {
      this.discovering = false;
    }
  }

  /**
   * Attempt to add port mapping (i.e.
   * remote:8333->local:8333) via UPNP.
   * @returns {Promise}
   */

  async discoverGateway() {
    const src = this.options.publicPort;
    const dest = this.options.port;

    // Pointless if we're not listening.
    if (!this.options.listen)
      return false;

    // UPNP is always optional, since
    // it's likely to not work anyway.
    if (!this.options.upnp)
      return false;

    let wan;
    try {
      this.logger.debug('Discovering internet gateway (upnp).');
      wan = await UPNP.discover();
    } catch (e) {
      this.logger.debug('Could not discover internet gateway (upnp).');
      this.logger.debug(e);
      return false;
    }

    let host;
    try {
      host = await wan.getExternalIP();
    } catch (e) {
      this.logger.debug('Could not find external IP (upnp).');
      this.logger.debug(e);
      return false;
    }

    if (this.hosts.addLocal(host, src, scores.UPNP))
      this.logger.info('External IP found (upnp): %s.', host);

    this.logger.debug(
      'Adding port mapping %d->%d.',
      src, dest);

    try {
      await wan.addPortMapping(host, src, dest);
    } catch (e) {
      this.logger.debug('Could not add port mapping (upnp).');
      this.logger.debug(e);
      return false;
    }

    return true;
  }

  /**
   * Queue the saved hosts a handshake last succeeded with, to dial first.
   * A saved table is mostly addresses gossiped by earlier peers, often stale
   * or unroutable; Bitcoin Core reconnects to its last peers (anchors) the
   * same way.
   */

  restoreKnownGood() {
    this.knownGood = this.hosts.getKnownGood(this.options.maxOutbound * 2);
  }

  /**
   * Attempt to resolve DNS seeds if necessary.
   * @param {Boolean} checkPeers
   * @returns {Promise}
   */

  async discoverSeeds(checkPeers) {
    if (this.hosts.dnsSeeds.length === 0)
      return;

    const max = Math.min(2, this.options.maxOutbound);
    const size = this.hosts.size();

    let total = 0;
    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (!peer.outbound)
        continue;

      if (peer.connected) {
        if (++total > max)
          break;
      }
    }

    // With no host in the table that ever answered, it is as good as empty.
    const untried = !checkPeers && this.knownGood.length === 0;

    if (size === 0 || untried || (checkPeers && total < max)) {
      this.logger.warning('Could not find enough peers.');
      this.logger.warning('Hitting DNS seeds...');

      await this.hosts.discoverSeeds();

      this.logger.info(
        'Resolved %d hosts from DNS seeds.',
        this.hosts.size() - size);

      if (this.hosts.size() === 0) {
        this.logger.warning('DNS seeds returned no hosts, using fixed seeds.');
        this.hosts.injectSeeds();
      }

      this.refill();
    }
  }

  /**
   * Attempt to discover external IP via DNS.
   * @returns {Promise}
   */

  async discoverExternal() {
    const port = this.options.publicPort;

    // Pointless if we're not listening.
    if (!this.options.listen)
      return;

    // Never hit a DNS server if
    // we're using an outbound proxy.
    if (this.options.proxy)
      return;

    // Try not to hit this if we can avoid it.
    if (this.hosts.local.size > 0)
      return;

    let host4 = null;

    try {
      host4 = await dns.getIPv4(2000);
    } catch (e) {
      this.logger.debug('Could not find external IPv4 (dns).');
      this.logger.debug(e);
    }

    if (host4 && this.hosts.addLocal(host4, port, scores.DNS))
      this.logger.info('External IPv4 found (dns): %s.', host4);

    let host6 = null;

    try {
      host6 = await dns.getIPv6(2000);
    } catch (e) {
      this.logger.debug('Could not find external IPv6 (dns).');
      this.logger.debug(e);
    }

    if (host6 && this.hosts.addLocal(host6, port, scores.DNS))
      this.logger.info('External IPv6 found (dns): %s.', host6);
  }

  /**
   * Handle incoming connection.
   * @private
   * @param {net.Socket} socket
   */

  handleSocket(socket) {
    if (!socket.remoteAddress) {
      this.logger.debug('Ignoring disconnected peer.');
      socket.destroy();
      return;
    }

    const ip = IP.normalize(socket.remoteAddress);

    // Pages over WebTransport have slots of their own: they and nodes
    // over TCP do not crowd each other out.
    const wt = Boolean(socket.webTransport);
    const {tcp, webTransport} = this.inboundCounts();
    const full = wt
      ? webTransport >= this.options.wtMaxInbound
      : tcp >= this.options.maxInbound;

    if (full) {
      this.logger.debug('Ignoring peer: too many inbound%s (%s).',
        wt ? ' over WebTransport' : '', ip);
      socket.destroy();
      return;
    }

    if (this.hosts.isBanned(ip)) {
      this.logger.debug('Ignoring banned peer (%s).', ip);
      socket.destroy();
      return;
    }

    // As Bitcoin ABC: a discouraged peer only while slots are left.
    const slots = wt ? this.options.wtMaxInbound - webTransport
      : this.options.maxInbound - tcp;
    if (slots <= 1 && this.isDiscouraged(ip)) {
      this.logger.debug('Ignoring discouraged peer (%s).', ip);
      socket.destroy();
      return;
    }

    const host = IP.toHostname(ip, socket.remotePort);

    assert(!this.peers.map.has(host), 'Port collision.');

    this.addInbound(socket);
  }

  /**
   * Add a loader peer. Necessary for
   * a sync to even begin.
   * @private
   */

  addLoader() {
    if (!this.opened)
      return;

    assert(!this.peers.load);

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (!peer.outbound || peer.rtc)
        continue;

      this.logger.info(
        'Repurposing peer for loader (%s).',
        peer.hostname());

      this.setLoader(peer);

      return;
    }

    // No node: a page peer holding blocks, if we have one.
    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (!this.hasBlockRange(peer))
        continue;

      this.logger.info('Syncing from page peer (%s).', peer.hostname());

      this.setLoader(peer);

      return;
    }

    const addr = this.getHost();

    if (!addr) {
      // A page with no node to dial just now (each tried moments ago): try
      // again soon. Nothing else would: a refill follows a peer's close,
      // and there is none to close.
      if (this.options.webTransport && this.connected)
        this.refill();
      return;
    }

    const peer = this.createOutbound(addr);

    this.logger.info('Adding loader peer (%s).', peer.hostname());

    this.peers.add(peer);

    this.setLoader(peer);
  }

  /**
   * Add a loader peer. Necessary for
   * a sync to even begin.
   * @private
   */

  setLoader(peer) {
    if (!this.opened)
      return;

    assert(peer.outbound || this.hasBlockRange(peer));
    assert(!this.peers.load);
    assert(!peer.loader);

    peer.loader = true;
    this.peers.load = peer;

    this.sendSync(peer);

    this.emit('loader', peer);
  }

  /**
   * Start the blockchain sync.
   */

  startSync() {
    if (!this.opened || !this.connected)
      return;

    this.syncing = true;
    this.resync(false);
  }

  /**
   * Force sending of a sync to each peer.
   */

  forceSync() {
    if (!this.opened || !this.connected)
      return;

    this.resync(true);
  }

  /**
   * Send a sync to each peer.
   */

  sync(force) {
    this.resync(false);
  }

  /**
   * Stop the sync.
   * @private
   */

  stopSync() {
    if (!this.syncing)
      return;

    this.syncing = false;

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (!peer.outbound)
        continue;

      if (!peer.syncing)
        continue;

      peer.syncing = false;
      peer.merkleBlock = null;
      peer.merkleTime = -1;
      peer.merkleMatches = 0;
      peer.merkleMap = null;
      peer.blockTime = -1;
      peer.blockMap.clear();
      peer.compactBlocks.clear();
    }

    this.blockMap.clear();
    this.compactBlocks.clear();
  }

  /**
   * Send a sync to each peer.
   * @private
   * @param {Boolean?} force
   * @returns {Promise}
   */

  async resync(force) {
    if (!this.syncing)
      return;

    let locator;
    try {
      locator = await this.chain.getLocator();
    } catch (e) {
      this.emit('error', e);
      return;
    }

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (!peer.outbound)
        continue;

      if (!force && peer.syncing)
        continue;

      this.sendLocator(locator, peer);
    }
  }

  /**
   * Test whether a peer is sync-worthy.
   * @param {Peer} peer
   * @returns {Boolean}
   */

  isSyncable(peer) {
    if (!this.syncing)
      return false;

    if (peer.destroyed)
      return false;

    if (!peer.handshake)
      return false;

    if (!(peer.services & services.NETWORK) && !this.hasBlockRange(peer))
      return false;

    if (!peer.loader) {
      if (!this.chain.synced)
        return false;
    }

    return true;
  }

  /**
   * Start syncing from peer.
   * @method
   * @param {Peer} peer
   * @returns {Promise}
   */

  async sendSync(peer) {
    if (peer.syncing)
      return false;

    if (!this.isSyncable(peer))
      return false;

    peer.syncing = true;
    peer.blockTime = Date.now();

    let locator;
    try {
      locator = await this.chain.getLocator();
    } catch (e) {
      peer.syncing = false;
      peer.blockTime = -1;
      this.emit('error', e);
      return false;
    }

    return this.sendLocator(locator, peer);
  }

  /**
   * Send a chain locator and start syncing from peer.
   * @method
   * @param {Hash[]} locator
   * @param {Peer} peer
   * @returns {Boolean}
   */

  sendLocator(locator, peer) {
    if (!this.isSyncable(peer))
      return false;

    // Ask for the mempool if we're synced.
    if (this.options.requestMempool) {
      if (peer.loader && this.chain.synced)
        peer.sendMempool();
    }

    peer.syncing = true;
    peer.blockTime = Date.now();

    if (this.checkpoints) {
      peer.sendGetHeaders(locator, this.headerTip.hash);
      return true;
    }

    peer.sendGetBlocks(locator);

    return true;
  }

  /**
   * Send `mempool` to all peers.
   */

  sendMempool() {
    for (let peer = this.peers.head(); peer; peer = peer.next)
      peer.sendMempool();
  }

  /**
   * Send `getaddr` to all peers.
   */

  sendGetAddr() {
    for (let peer = this.peers.head(); peer; peer = peer.next)
      peer.sendGetAddr();
  }

  /**
   * Request header chain blocks from every peer that can serve them, up
   * to each peer's share of the download window. Runs again whenever a
   * block arrives or a peer comes or goes.
   * @private
   */

  requestHeaderBlocks() {
    if (!this.opened || !this.checkpoints)
      return;

    // Only once the header chain reaches the checkpoint it was asked for.
    const tail = this.headerChain.tail;

    if (!tail || tail.height !== this.headerTip.height)
      return;

    const peers = [];

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (this.isBlockSource(peer))
        peers.push(peer);
    }

    if (peers.length === 0)
      return;

    // Size the window from recent blocks so that what is in flight or
    // waiting to connect stays near BLOCK_BUFFER_BYTES, with at least
    // one block per peer. Each peer also holds at most PEER_BLOCK_BYTES of
    // its own blocks, so the first peer to connect cannot take the whole
    // window. (In SPV what waits is filtered, though some peers send
    // full blocks.)
    const size = this.blockSizeEstimate();
    const fit = Math.floor(Pool.BLOCK_BUFFER_BYTES / size);
    const window = Math.max(peers.length,
      Math.min(Pool.MAX_HEADER_WINDOW, fit));

    // A peer sending full blocks while others filter would hold up the
    // blocks behind its own: keep it to one at a time.
    const filtering = peers.filter(peer => !peer.sendsFullBlocks).length;
    const limited = peer => this.options.spv && peer.sendsFullBlocks
      && filtering > 0;
    const sharers = filtering > 0 && this.options.spv
      ? filtering
      : peers.length;

    let room = window - this.blockMap.size - this.blockBuffer.size;

    for (const peer of peers) {
      const own = this.blockSizeEstimate(peer);
      const perPeer = Math.floor(Pool.PEER_BLOCK_BYTES / own);
      const share = limited(peer)
        ? 1
        : Math.min(Math.ceil(window / sharers),
          Math.max(1, Math.min(Pool.MAX_PEER_BLOCKS, perPeer)));

      const items = [];

      while (room > 0 && peer.blockMap.size + items.length < share) {
        const node = this.nextHeader();

        if (!node)
          break;

        items.push(node.hash);
        room -= 1;
      }

      if (items.length > 0)
        this.getBlock(peer, items);
    }
  }

  /**
   * Size to plan header chain downloads for: the largest of the recent
   * blocks, or the largest possible before any has arrived. Sizes swing
   * from bytes to 32 MB within a few blocks on testnet, so an average
   * would queue large blocks as if they were small.
   * @private
   * @param {Peer} [peer] - Of what this peer sent; of what waits to
   * connect if none.
   * @returns {Number}
   */

  blockSizeEstimate(peer) {
    const sizes = peer ? peer.blockSizes : this.blockSizes;

    if (sizes.length === 0)
      return Pool.INITIAL_BLOCK_SIZE;

    return Math.max(...sizes);
  }

  /**
   * Whether a peer can serve the blocks of the current header chain.
   * @private
   * @param {Peer} peer
   * @returns {Boolean}
   */

  isBlockSource(peer) {
    if (!peer.outbound || !peer.handshake || peer.destroyed)
      return false;

    if (!(peer.services & services.NETWORK))
      return false;

    return Math.max(peer.height, peer.bestHeight) >= this.headerTip.height;
  }

  /**
   * Next header chain entry to request: retries first, lowest first.
   * @private
   * @returns {HeaderEntry|null}
   */

  nextHeader() {
    while (this.headerRetry.length > 0) {
      const node = this.headerRetry.shift();

      if (this.headerIndex.has(node.hash)
          && !this.blockMap.has(node.hash)
          && !this.blockBuffer.has(node.hash)) {
        return node;
      }
    }

    const node = this.headerNext;

    if (node)
      this.headerNext = node.next;

    return node;
  }

  /**
   * Queue a header chain entry to be requested again.
   * @private
   * @param {HeaderEntry} node
   */

  retryHeader(node) {
    const retry = this.headerRetry;

    let i = retry.length;

    while (i > 0 && retry[i - 1].height > node.height)
      i -= 1;

    retry.splice(i, 0, node);
  }

  /**
   * Update all peer heights by their best hash.
   * @param {Hash} hash
   * @param {Number} height
   */

  resolveHeight(hash, height) {
    let total = 0;

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (!peer.bestHash || !peer.bestHash.equals(hash))
        continue;

      if (peer.bestHeight !== height) {
        peer.bestHeight = height;
        total += 1;
      }
    }

    if (total > 0)
      this.logger.debug('Resolved height for %d peers.', total);
  }

  /**
   * Note a block a peer announced, if we know it, for the chain sync check.
   * @private
   * @param {Peer} peer
   * @param {Hash} hash
   * @returns {Promise}
   */

  async noteBlock(peer, hash) {
    if (this.options.spv || !this.chain.synced)
      return;

    const entry = await this.chain.getEntryByHash(hash);

    if (entry)
      this.noteEntry(peer, entry);
  }

  /**
   * Note an entry a peer has: its best known, if it has more work. As
   * Bitcoin ABC's, the first outbound peers to give us one with as much
   * work as our tip are never dropped for their chain.
   * @private
   * @param {Peer} peer
   * @param {ChainEntry} entry
   */

  noteEntry(peer, entry) {
    if (this.options.spv)
      return;

    if (!peer.bestKnown || entry.chainwork.gt(peer.bestKnown.chainwork))
      peer.bestKnown = entry;

    if (!peer.outbound || peer.chainSync.protect)
      return;

    if (entry.chainwork.lt(this.chain.tip.chainwork))
      return;

    let protect = 0;
    for (let p = this.peers.head(); p; p = p.next) {
      if (p.chainSync.protect)
        protect += 1;
    }

    if (protect < MAX_PROTECTED_OUTBOUND) {
      peer.chainSync.protect = true;
      this.chainSyncHosts.delete(peer.hostname());
    }
  }

  /**
   * Whether a peer is an outbound one, for SPV sync, that serves no bloom
   * filters: only an SPV pool without requireBloom keeps such a peer.
   * @private
   * @param {Peer} peer
   * @returns {Boolean}
   */

  isBloomless(peer) {
    return this.options.spv && !this.options.requireBloom
      && peer.outbound && !peer.avalancheOutbound && !peer.rtc
      && !(peer.services & services.BLOOM);
  }

  /**
   * Outbound peers serving no bloom filters, `except` one.
   * @private
   * @param {Peer?} except
   * @returns {Number}
   */

  bloomlessOutbound(except = null) {
    let count = 0;
    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (peer !== except && peer.handshake && this.isBloomless(peer))
        count += 1;
    }
    return count;
  }

  /**
   * How many outbound peers may serve no bloom filters: half the slots.
   * @private
   * @returns {Number}
   */

  maxBloomless() {
    return Math.max(1, Math.floor(this.options.maxOutbound / 2));
  }

  /**
   * Whether a peer is one of the nodes we were told to connect to.
   * @private
   * @param {Peer} peer
   * @returns {Boolean}
   */

  isManual(peer) {
    const hostname = peer.hostname();
    return this.hosts.nodes.some(addr => addr.hostname === hostname);
  }

  /**
   * Run the chain sync check on every outbound peer.
   * @private
   * @returns {Promise}
   */

  async checkChainSync() {
    if (!this.chain.synced)
      return;

    const now = this.network.now();

    for (let peer = this.peers.head(); peer; peer = peer.next)
      await this.considerEviction(peer, now);
  }

  /**
   * Drop an outbound peer left on a chain with less work than ours, as
   * Bitcoin ABC's ConsiderEviction. If it announces nothing with the work
   * of our tip in CHAIN_SYNC_TIMEOUT, ask it once for the blocks after our
   * tip's parent; still behind HEADERS_RESPONSE_TIME later, it goes.
   * @private
   * @param {Peer} peer
   * @param {Number} now - Seconds.
   * @returns {Promise}
   */

  async considerEviction(peer, now) {
    if (!peer.outbound || !peer.handshake || peer.destroyed || !peer.syncing)
      return;

    if (peer.chainSync.protect || this.isManual(peer))
      return;

    const hostname = peer.hostname();

    // Connected again: where its last connection left off.
    if (peer.chainSync.timeout === 0 && this.chainSyncHosts.has(hostname))
      peer.chainSync = this.chainSyncHosts.get(hostname);

    const state = peer.chainSync;
    const tip = this.chain.tip;
    const best = peer.bestKnown;

    if (best && best.chainwork.gte(tip.chainwork)) {
      state.timeout = 0;
      state.work = null;
      state.sentGetBlocks = false;
      this.chainSyncHosts.delete(hostname);
      return;
    }

    // Behind our tip, noticed for the first time, or caught up with the
    // tip we last checked against: give it until a new timeout.
    if (state.timeout === 0
        || (state.work && best && best.chainwork.gte(state.work.chainwork))) {
      state.timeout = now + CHAIN_SYNC_TIMEOUT;
      state.work = tip;
      state.sentGetBlocks = false;

      this.chainSyncHosts.delete(hostname);
      this.chainSyncHosts.set(hostname, state);

      if (this.chainSyncHosts.size > MAX_CHAIN_SYNC_HOSTS) {
        const oldest = this.chainSyncHosts.keys().next().value;
        this.chainSyncHosts.delete(oldest);
      }

      return;
    }

    if (now <= state.timeout)
      return;

    if (state.sentGetBlocks) {
      this.logger.info(
        'Disconnecting outbound peer for old chain, best known block %s (%s).',
        best ? best.rhash() : '<none>', peer.hostname());

      this.dropOldChain(peer);
      return;
    }

    // Its answer, an inv of the blocks it has from there, updates its
    // best known.
    const locator = await this.chain.getLocator(state.work.prevBlock);

    if (peer.destroyed)
      return;

    peer.sendGetBlocks(locator);
    state.sentGetBlocks = true;
    state.timeout = now + HEADERS_RESPONSE_TIME;
  }

  /**
   * Close a peer on another chain. An outbound one is not dialed again,
   * and leaves the host list, so a restart does not dial it either.
   * @private
   * @param {Peer} peer
   */

  dropOldChain(peer) {
    if (peer.outbound) {
      const hostname = peer.hostname();

      this.oldChain.add(hostname);
      this.chainSyncHosts.delete(hostname);
      this.hosts.remove(hostname);

      if (this.oldChain.size > MAX_DISCOURAGED)
        this.oldChain.delete(this.oldChain.values().next().value);
    }

    peer.destroy();
  }

  /**
   * Whether a getheaders or getblocks locator is from another chain: its
   * tip is not one we know, and it meets our chain more than
   * OTHER_CHAIN_DEPTH below our tip. A peer behind us names a tip on our
   * chain; a peer on a short fork meets it near the tip.
   * @private
   * @param {Hash[]} locator
   * @param {Hash} fork - Where it meets our main chain.
   * @returns {Promise} - Returns Number, the depth, or -1.
   */

  async otherChainDepth(locator, fork) {
    if (locator.length === 0 || !fork)
      return -1;

    if (await this.chain.hasEntry(locator[0]))
      return -1;

    const entry = await this.chain.getEntry(fork);

    if (!entry)
      return -1;

    const depth = this.chain.height - entry.height;

    return depth > OTHER_CHAIN_DEPTH ? depth : -1;
  }

  /**
   * Find the next checkpoint.
   * @private
   * @param {Number} height
   * @returns {Object}
   */

  getNextTip(height) {
    for (const next of this.network.checkpoints) {
      if (next.height > height)
        return new HeaderEntry(next.hash, next.height);
    }

    throw new Error('Next checkpoint not found.');
  }

  /**
   * Announce broadcast list to peer.
   * @param {Peer} peer
   */

  announceList(peer) {
    const blocks = [];
    const txs = [];

    for (const item of this.invMap.values()) {
      switch (item.type) {
        case invTypes.BLOCK:
          blocks.push(item.msg);
          break;
        case invTypes.TX:
          txs.push(item.msg);
          break;
        default:
          assert(false, 'Bad item type.');
          break;
      }
    }

    if (blocks.length > 0)
      peer.announceBlock(blocks);

    if (txs.length > 0)
      peer.announceTX(txs);
  }

  /**
   * Get a block/tx from the broadcast map.
   * @private
   * @param {Peer} peer
   * @param {InvItem} item
   * @returns {Promise}
   */

  getBroadcasted(peer, item) {
    const type = item.isTX() ? invTypes.TX : invTypes.BLOCK;
    const entry = this.invMap.get(item.hash);

    if (!entry)
      return null;

    if (type !== entry.type) {
      this.logger.debug(
        'Peer requested item with the wrong type (%s).',
        peer.hostname());
      return null;
    }

    this.logger.debug(
      'Peer requested %s %h as a %s packet (%s).',
      item.isTX() ? 'tx' : 'block',
      item.hash,
      'normal',
      peer.hostname());

    entry.handleAck(peer);

    return entry.msg;
  }

  /**
   * Get a block/tx either from the broadcast map, mempool, or blockchain.
   * @method
   * @private
   * @param {Peer} peer
   * @param {InvItem} item
   * @returns {Promise}
   */

  async getItem(peer, item) {
    const entry = this.getBroadcasted(peer, item);

    if (entry)
      return entry;

    // What we relay, we serve to whomever we told of it.
    if (item.isTX() && this.relay) {
      const tx = this.relay.get(item.hash);
      if (tx)
        return tx;
    }

    if (this.isSelfish(peer))
      return null;

    if (item.isTX()) {
      if (!this.mempool)
        return this.relay ? this.relay.get(item.hash) : null;
      return this.mempool.getTX(item.hash);
    }

    if (this.chain.options.spv) {
      if (!this.servesPage(peer))
        return null;
      const raw = this.window.get(item.hash);
      return raw ? Block.fromRaw(raw) : null;
    }

    if (this.chain.options.prune)
      return null;

    return this.chain.getBlock(item.hash);
  }

  /**
   * Send a block from the broadcast list or chain.
   * @method
   * @private
   * @param {Peer} peer
   * @param {InvItem} item
   * @returns {Boolean}
   */

  async sendBlock(peer, item) {
    const broadcasted = this.getBroadcasted(peer, item);

    // Check for a broadcasted item first.
    if (broadcasted) {
      peer.send(new packets.BlockPacket(broadcasted));
      return true;
    }

    // A page, to a page: from its window.
    if (this.chain.options.spv && this.servesPage(peer)) {
      const raw = this.window.get(item.hash);
      if (!raw)
        return false;
      peer.sendRaw('block', raw);
      return true;
    }

    if (this.options.selfish
        || this.chain.options.spv
        || this.chain.options.prune) {
      return false;
    }

    // We have have the same serialization, we
    // can write the raw binary to the socket.
    const block = await this.chain.getRawBlock(item.hash);

    if (block) {
      peer.sendRaw('block', block);
      return true;
    }

    return false;
  }

  /**
   * Create an outbound peer with no special purpose.
   * @private
   * @param {NetAddress} addr
   * @returns {Peer}
   */

  createOutbound(addr) {
    const peer = Peer.fromOutbound(this.options, addr);

    this.hosts.markAttempt(addr.hostname);

    this.bindPeer(peer);

    this.logger.debug('Connecting to %s.', peer.hostname());

    peer.tryOpen();

    return peer;
  }

  /**
   * Accept an inbound socket.
   * @private
   * @param {net.Socket} socket
   * @returns {Peer}
   */

  createInbound(socket) {
    const peer = Peer.fromInbound(this.options, socket);

    this.bindPeer(peer);

    peer.tryOpen();

    return peer;
  }

  /**
   * Allocate new peer id.
   * @returns {Number}
   */

  uid() {
    const MAX = Number.MAX_SAFE_INTEGER;

    if (this.id >= MAX - this.peers.size() - 1)
      this.id = 0;

    // Once we overflow, there's a chance
    // of collisions. Unlikely to happen
    // unless we have tried to connect 9
    // quadrillion times, but still
    // account for it.
    do {
      this.id += 1;
    } while (this.peers.find(this.id));

    return this.id;
  }

  /**
   * Bind to peer events.
   * @private
   * @param {Peer} peer
   */

  bindPeer(peer) {
    peer.id = this.uid();

    peer.onPacket = (packet) => {
      return this.handlePacket(peer, packet);
    };

    peer.on('error', (err) => {
      this.logger.debug(err);
    });

    peer.once('connect', () => {
      this.handleConnect(peer);
    });

    peer.once('open', () => {
      this.handleOpen(peer);
    });

    peer.once('close', (connected) => {
      this.handleClose(peer, connected);
    });

    peer.once('ban', () => {
      this.handleBan(peer);
    });
  }

  /**
   * Handle peer packet event.
   * @method
   * @private
   * @param {Peer} peer
   * @param {Packet} packet
   * @returns {Promise}
   */

  async handlePacket(peer, packet) {
    switch (packet.type) {
      case packetTypes.VERSION:
        await this.handleVersion(peer, packet);
        break;
      case packetTypes.VERACK:
        await this.handleVerack(peer, packet);
        break;
      case packetTypes.PING:
        await this.handlePing(peer, packet);
        break;
      case packetTypes.PONG:
        await this.handlePong(peer, packet);
        break;
      case packetTypes.GETADDR:
        await this.handleGetAddr(peer, packet);
        break;
      case packetTypes.ADDR:
        await this.handleAddr(peer, packet);
        break;
      case packetTypes.INV:
        await this.handleInv(peer, packet);
        break;
      case packetTypes.GETDATA:
        await this.handleGetData(peer, packet);
        break;
      case packetTypes.NOTFOUND:
        await this.handleNotFound(peer, packet);
        break;
      case packetTypes.GETBLOCKS:
        await this.handleGetBlocks(peer, packet);
        break;
      case packetTypes.GETHEADERS:
        await this.handleGetHeaders(peer, packet);
        break;
      case packetTypes.HEADERS:
        await this.handleHeaders(peer, packet);
        break;
      case packetTypes.SENDHEADERS:
        await this.handleSendHeaders(peer, packet);
        break;
      case packetTypes.BLOCK:
        await this.handleBlock(peer, packet);
        break;
      case packetTypes.TX:
        await this.handleTX(peer, packet);
        break;
      case packetTypes.REJECT:
        await this.handleReject(peer, packet);
        break;
      case packetTypes.MEMPOOL:
        await this.handleMempool(peer, packet);
        break;
      case packetTypes.FILTERLOAD:
        await this.handleFilterLoad(peer, packet);
        break;
      case packetTypes.FILTERADD:
        await this.handleFilterAdd(peer, packet);
        break;
      case packetTypes.FILTERCLEAR:
        await this.handleFilterClear(peer, packet);
        break;
      case packetTypes.MERKLEBLOCK:
        await this.handleMerkleBlock(peer, packet);
        break;
      case packetTypes.FEEFILTER:
        await this.handleFeeFilter(peer, packet);
        break;
      case packetTypes.SENDCMPCT:
        await this.handleSendCmpct(peer, packet);
        break;
      case packetTypes.CMPCTBLOCK:
        await this.handleCmpctBlock(peer, packet);
        break;
      case packetTypes.GETBLOCKTXN:
        await this.handleGetBlockTxn(peer, packet);
        break;
      case packetTypes.BLOCKTXN:
        await this.handleBlockTxn(peer, packet);
        break;
      case packetTypes.UNKNOWN:
        await this.handleUnknown(peer, packet);
        break;
      default:
        assert(false, 'Bad packet type.');
        break;
    }

    this.emit('packet', packet, peer);
  }

  /**
   * Handle peer connect event.
   * @method
   * @private
   * @param {Peer} peer
   */

  async handleConnect(peer) {
    this.logger.info('Connected to %s.', peer.hostname());

    if (peer.outbound)
      this.hosts.markSuccess(peer.hostname());

    this.emit('peer connect', peer);
  }

  /**
   * Handle peer open event.
   * @method
   * @private
   * @param {Peer} peer
   */

  async handleOpen(peer) {
    // Without requireBloom, peers lacking bloom filters take at most half
    // the outbound slots, so peers serving them are not crowded out.
    if (this.isBloomless(peer) && !this.isManual(peer)
        && this.bloomlessOutbound(peer) >= this.maxBloomless()) {
      this.logger.debug(
        'Keeping room for peers with bloom filters, dropping (%s).',
        peer.hostname());
      peer.destroy();
      return;
    }

    // Advertise our address.
    if (!this.options.selfish && this.options.listen) {
      const addr = this.hosts.getLocal(peer.address);
      if (addr)
        peer.send(new packets.AddrPacket([addr]));
    }

    // We want compact blocks!
    if (this.options.compact)
      peer.sendCompact(this.options.blockMode);

    // Find some more peers.
    if (!this.hosts.isFull())
      peer.sendGetAddr();

    // Our WebTransport endpoint, told; a page asks for the rest.
    const wtaddr = this.getLocalWTAddr();
    if (wtaddr)
      peer.send(new packets.UnknownPacket('wtaddr', WTAddr.encode([wtaddr])));

    if (this.options.webTransport)
      peer.send(new packets.UnknownPacket('getwtaddr', Buffer.alloc(0)));

    // WebRTC: a page here can be introduced, if it can be dialed through
    // us; another bcash node learns the pages we know.
    if (!this.options.spv) {
      if (this.isPagePeer(peer)) {
        if (this.getLocalWTAddr()) {
          const config = Buffer.alloc(2);
          config.writeUInt16LE(this.stun ? this.options.stunPort : 0);
          this.sendRTC(peer, 'rtcconfig', config);
        }
      } else if (this.isRTCRelay(peer)) {
        const records = this.rtcRecords.toArray().slice(0, MAX_RTCADDR);
        if (records.length > 0)
          this.sendRTC(peer, 'rtcaddr', RTCRecord.encodeList(records));
      }
    }

    // A page tells its page peers the blocks it holds.
    if (this.window && peer.rtc)
      this.sendBlockRange(peer);

    // Relay our spv filter if we have one, to peers that take one: an
    // avalanche peer may not. A page with a window takes ours.
    if (this.spvFilter && ((peer.services & services.BLOOM) || peer.rtc)) {
      peer.sendFilterLoad(this.getLoadFilter());
      peer.spvFilterLoaded = true;
    }

    // Each connection, a reconnection too: what already waits in its
    // mempool for our filter. Before we are synced, the sync asks.
    if (this.options.spv && this.options.requestMempool
        && peer.spvFilterLoaded && this.chain.synced) {
      peer.sendMempool();
    }

    // Announce our currently broadcasted items.
    this.announceList(peer);

    // Set a fee rate filter.
    if (this.options.feeRate !== -1)
      peer.sendFeeRate(this.options.feeRate);

    // Avalanche peers without NODE_NETWORK do not serve blocks.
    const serves = (peer.services & services.NETWORK) !== 0;

    // Start syncing the chain.
    if (peer.outbound && serves)
      this.sendSync(peer);

    // A page peer: who we are, and whom it knows.
    if (this.rtc && peer.rtc)
      this.rtc.handlePeerOpen(peer);

    // Pages over WebRTC neither vote nor are in the host list.
    if (this.avalanche && !peer.rtc)
      this.avalanche.addPeer(peer);

    if (peer.outbound && !peer.rtc)
      this.hosts.markAck(peer.hostname(), peer.services);

    if (peer.outbound && serves) {
      // If we don't have an ack'd
      // loader yet consider it dead.
      if (!peer.loader) {
        if (this.peers.load && !this.peers.load.handshake) {
          assert(this.peers.load.loader);
          this.peers.load.loader = false;
          this.peers.load = null;
        }
      }

      // If we do not have a loader,
      // use this peer.
      if (!this.peers.load)
        this.setLoader(peer);

      // A new peer can take a share of the header chain blocks.
      this.requestHeaderBlocks();
    }

    this.emit('peer open', peer);
  }

  /**
   * Handle peer close event.
   * @method
   * @private
   * @param {Peer} peer
   * @param {Boolean} connected
   */

  async handleClose(peer, connected) {
    const outbound = peer.outbound;
    const loader = peer.loader;
    const pending = [...peer.blockMap.keys()];

    this.removePeer(peer);

    if (this.avalanche)
      this.avalanche.removePeer(peer);

    this.forgetRTCPeer(peer);

    // Blocks it owed the window: from another peer.
    if (this.window && peer.windowMap && peer.windowMap.size > 0)
      this.fillWindow();

    if (loader) {
      this.logger.info('Removed loader peer (%s).', peer.hostname());
      if (this.checkpoints)
        this.resetChain();
    }

    // Hand the header chain blocks it still owed to the other peers.
    if (this.checkpoints) {
      for (const hash of pending) {
        const node = this.headerIndex.get(hash);
        if (node)
          this.retryHeader(node);
      }
      this.requestHeaderBlocks();
    }

    this.nonces.remove(peer.hostname());

    this.emit('peer close', peer, connected);

    if (!this.opened)
      return;

    if (this.disconnecting)
      return;

    const size = peer.blockMap.size;

    if (this.chain.synced && size > 0) {
      this.logger.warning('Peer disconnected with requested blocks.');
      this.logger.warning('Resending sync...');
      this.forceSync();
    }

    if (!outbound)
      return;

    this.refill();
  }

  /**
   * Handle ban event.
   * @method
   * @private
   * @param {Peer} peer
   */

  async handleBan(peer) {
    this.ban(peer.address);
    this.emit('ban', peer);
  }

  /**
   * Handle peer version event.
   * @method
   * @private
   * @param {Peer} peer
   * @param {VersionPacket} packet
   */

  async handleVersion(peer, packet) {
    this.logger.info(
      'Received version (%s): version=%d height=%d services=%s agent=%s',
      peer.hostname(),
      packet.version,
      packet.height,
      packet.services.toString(2),
      packet.agent);

    // A page's clock is not one to adjust ours by.
    if (!peer.rtc)
      this.network.time.add(peer.hostname(), packet.time);
    this.nonces.remove(peer.hostname());

    if (!peer.outbound && packet.remote.isRoutable())
      this.hosts.markLocal(packet.remote);
  }

  /**
   * Handle `verack` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {VerackPacket} packet
   */

  async handleVerack(peer, packet) {
    ;
  }

  /**
   * Handle `ping` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {PingPacket} packet
   */

  async handlePing(peer, packet) {
    ;
  }

  /**
   * Handle `pong` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {PongPacket} packet
   */

  async handlePong(peer, packet) {
    ;
  }

  /**
   * Handle `getaddr` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {GetAddrPacket} packet
   */

  async handleGetAddr(peer, packet) {
    if (this.options.selfish)
      return;

    if (peer.sentAddr) {
      this.logger.debug(
        'Ignoring repeated getaddr (%s).',
        peer.hostname());
      return;
    }

    peer.sentAddr = true;

    const addrs = this.hosts.toArray();
    const items = [];

    for (const addr of addrs) {
      if (!peer.addrFilter.added(addr.hostname, 'ascii'))
        continue;

      items.push(addr);

      if (items.length === 1000)
        break;
    }

    if (items.length === 0)
      return;

    this.logger.debug(
      'Sending %d addrs to peer (%s)',
      items.length,
      peer.hostname());

    peer.send(new packets.AddrPacket(items));
  }

  /**
   * Handle peer addr event.
   * @method
   * @private
   * @param {Peer} peer
   * @param {AddrPacket} packet
   */

  async handleAddr(peer, packet) {
    const addrs = packet.items;
    const now = this.network.now();
    const services = this.options.getRequiredServices();

    // As Bitcoin ABC: more than a peer may send is misbehavior.
    if (addrs.length > MAX_ADDR) {
      this.logger.debug('Peer sent %d addrs (%s).',
        addrs.length, peer.hostname());
      this.discourage(peer);
      return;
    }

    // An answer to getavaaddr lists avalanche nodes, without their
    // services. Those on the default port listen: the rest are nodes
    // connected in from behind NAT, which cannot be dialed.
    const avaAddrs = this.avalanche
      && this.avalanche.answersAvaAddrs(peer);

    for (const addr of addrs) {
      if (avaAddrs && addr.port === this.network.port)
        addr.services |= common.services.AVALANCHE;

      peer.addrFilter.add(addr.hostname, 'ascii');

      if (!addr.isRoutable())
        continue;

      // Staking nodes often do not serve blocks. Keep them for the
      // avalanche connections; other peers are picked by services.
      if (!addr.hasServices(services)) {
        if (!this.avalanche || !addr.hasServices(common.services.AVALANCHE))
          continue;
      }

      if (addr.time <= 100000000 || addr.time > now + 10 * 60)
        addr.time = now - 5 * 24 * 60 * 60;

      if (addr.port === 0)
        continue;

      this.addAvalancheHost(addr, peer);

      this.hosts.add(addr, peer.address);
    }

    this.logger.info(
      'Received %d addrs (hosts=%d, peers=%d) (%s).',
      addrs.length,
      this.hosts.size(),
      this.peers.size(),
      peer.hostname());

    this.fillOutbound();
  }

  /**
   * Handle `inv` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {InvPacket} packet
   */

  async handleInv(peer, packet) {
    const unlock = await this.locker.lock();
    try {
      return await this._handleInv(peer, packet);
    } finally {
      unlock();
    }
  }

  /**
   * Handle `inv` packet (without a lock).
   * @method
   * @private
   * @param {Peer} peer
   * @param {InvPacket} packet
   */

  async _handleInv(peer, packet) {
    const items = packet.items;

    if (items.length > common.MAX_INV) {
      peer.increaseBan(100);
      return;
    }

    const blocks = [];
    const txs = [];
    const proofs = [];

    let unknown = -1;

    for (const item of items) {
      switch (item.type) {
        case invTypes.BLOCK:
          blocks.push(item.hash);
          break;
        case invTypes.TX:
          txs.push(item.hash);
          break;
        case avaInvTypes.AVA_PROOF:
          if (this.avalanche) {
            proofs.push(item.hash);
            continue;
          }
          unknown = item.type;
          continue;
        default:
          unknown = item.type;
          continue;
      }
      peer.invFilter.add(item.hash);
    }

    this.logger.spam(
      'Received inv packet with %d items: blocks=%d txs=%d (%s).',
      items.length, blocks.length, txs.length, peer.hostname());

    if (unknown !== -1) {
      this.logger.warning(
        'Peer sent an unknown inv type: %d (%s).',
        unknown, peer.hostname());
    }

    if (blocks.length > 0)
      await this.handleBlockInv(peer, blocks);

    if (txs.length > 0)
      await this.handleTXInv(peer, txs);

    if (proofs.length > 0)
      this.avalanche.handleProofInv(peer, proofs);
  }

  /**
   * Handle `inv` packet from peer (containing only BLOCK types).
   * @method
   * @private
   * @param {Peer} peer
   * @param {Hash[]} hashes
   * @returns {Promise}
   */

  async handleBlockInv(peer, hashes) {
    assert(hashes.length > 0);

    if (!this.syncing)
      return;

    for (const hash of hashes)
      await this.noteBlock(peer, hash);

    // Always keep track of the peer's best hash.
    if (!peer.loader || this.chain.synced) {
      const hash = hashes[hashes.length - 1];
      peer.bestHash = hash;
    }

    // Ignore for now if we're still syncing
    if (!this.chain.synced && !peer.loader)
      return;

    // Request headers instead.
    if (this.checkpoints)
      return;

    this.logger.debug(
      'Received %d block hashes from peer (%s).',
      hashes.length,
      peer.hostname());

    const items = [];

    let exists = null;

    for (let i = 0; i < hashes.length; i++) {
      const hash = hashes[i];

      // Resolve orphan chain.
      if (this.chain.hasOrphan(hash)) {
        this.logger.debug('Received known orphan hash (%s).', peer.hostname());
        await this.resolveOrphan(peer, hash);
        continue;
      }

      // Request the block if we don't have it.
      if (!await this.hasBlock(hash)) {
        items.push(hash);
        continue;
      }

      exists = hash;

      // Normally we request the hashContinue.
      // In the odd case where we already have
      // it, we can do one of two things: either
      // force re-downloading of the block to
      // continue the sync, or do a getblocks
      // from the last hash (this will reset
      // the hashContinue on the remote node).
      if (i === hashes.length - 1) {
        this.logger.debug('Received existing hash (%s).', peer.hostname());
        await this.getBlocks(peer, hash);
      }
    }

    // Attempt to update the peer's best height
    // with the last existing hash we know of.
    if (exists && this.chain.synced) {
      const height = await this.chain.getHeight(exists);
      if (height !== -1)
        peer.bestHeight = height;
    }

    this.getBlock(peer, items);
  }

  /**
   * Handle peer inv packet (txs).
   * @method
   * @private
   * @param {Peer} peer
   * @param {Hash[]} hashes
   */

  async handleTXInv(peer, hashes) {
    assert(hashes.length > 0);

    if (this.syncing && !this.chain.synced)
      return;

    this.ensureTX(peer, hashes);
  }

  /**
   * Handle `getdata` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {GetDataPacket} packet
   */

  async handleGetData(peer, packet) {
    const items = packet.items;

    if (items.length > common.MAX_INV) {
      this.logger.warning(
        'Peer sent inv with >50k items (%s).',
        peer.hostname());
      peer.increaseBan(100);
      peer.destroy();
      return;
    }

    const notFound = [];

    let txs = 0;
    let blocks = 0;
    let compact = 0;
    let unknown = -1;

    for (const item of items) {
      if (item.isTX()) {
        const tx = await this.getItem(peer, item);

        if (!tx) {
          notFound.push(item);
          continue;
        }

        // Coinbases are an insta-ban from any node.
        // This should technically never happen, but
        // it's worth keeping here just in case. A
        // 24-hour ban from any node is rough.
        if (tx.isCoinbase()) {
          notFound.push(item);
          this.logger.warning('Failsafe: tried to relay a coinbase.');
          continue;
        }

        peer.send(new packets.TXPacket(tx));

        txs += 1;

        continue;
      }

      switch (item.type) {
        case invTypes.BLOCK: {
          const result = await this.sendBlock(peer, item);
          if (!result) {
            notFound.push(item);
            continue;
          }
          blocks += 1;
          break;
        }
        case invTypes.FILTERED_BLOCK: {
          if (!this.options.bip37 && !this.servesPage(peer)) {
            this.logger.debug(
              'Peer requested a merkleblock without bip37 enabled (%s).',
              peer.hostname());
            peer.destroy();
            return;
          }

          if (!peer.spvFilter) {
            notFound.push(item);
            continue;
          }

          const block = await this.getItem(peer, item);

          if (!block) {
            notFound.push(item);
            continue;
          }

          const merkle = block.toMerkle(peer.spvFilter);

          peer.send(new packets.MerkleBlockPacket(merkle));

          for (const tx of merkle.txs) {
            peer.send(new packets.TXPacket(tx));
            txs += 1;
          }

          blocks += 1;

          break;
        }
        case invTypes.CMPCT_BLOCK: {
          const height = await this.chain.getHeight(item.hash);

          // Fallback to full block.
          if (height < this.chain.tip.height - 10) {
            const result = await this.sendBlock(peer, item);

            if (!result) {
              notFound.push(item);
              continue;
            }

            blocks += 1;

            break;
          }

          const block = await this.getItem(peer, item);

          if (!block) {
            notFound.push(item);
            continue;
          }

          peer.sendCompactBlock(block);

          blocks += 1;
          compact += 1;

          break;
        }
        case avaInvTypes.AVA_PROOF: {
          if (!this.avalanche) {
            unknown = item.type;
            notFound.push(item);
            continue;
          }
          if (this.avalanche.handleProofGetData(peer, [item.hash]).length > 0)
            notFound.push(item);
          continue;
        }
        default: {
          unknown = item.type;
          notFound.push(item);
          continue;
        }
      }

      if (peer.hashContinue && item.hash.equals(peer.hashContinue)) {
        peer.sendInv([new InvItem(invTypes.BLOCK, this.chain.tip.hash)]);
        peer.hashContinue = null;
      }

      // Wait for the peer to read
      // before we pull more data
      // out of the database.
      await peer.drain();
    }

    if (notFound.length > 0)
      peer.send(new packets.NotFoundPacket(notFound));

    if (txs > 0) {
      this.logger.debug(
        'Served %d txs with getdata (notfound=%d) (%s).',
        txs, notFound.length, peer.hostname());
    }

    if (blocks > 0) {
      this.logger.debug(
        'Served %d blocks with getdata (notfound=%d, cmpct=%d) (%s).',
        blocks, notFound.length, compact, peer.hostname());
    }

    if (unknown !== -1) {
      this.logger.warning(
        'Peer sent an unknown getdata type: %d (%s).',
        unknown, peer.hostname());
    }
  }

  /**
   * Handle peer notfound packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {NotFoundPacket} packet
   */

  async handleNotFound(peer, packet) {
    const items = packet.items;

    for (const item of items) {
      // A block for the window it does not have: another may.
      if (peer.windowMap && peer.windowMap.has(item.hash)) {
        peer.windowMap.delete(item.hash);
        continue;
      }

      if (!this.resolveItem(peer, item)) {
        this.logger.warning(
          'Peer sent notfound for unrequested item: %h (%s).',
          item.hash, peer.hostname());
        peer.destroy();
        return;
      }
    }
  }

  /**
   * Handle `getblocks` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {GetBlocksPacket} packet
   */

  async handleGetBlocks(peer, packet) {
    if (!this.chain.synced)
      return;

    if (this.isSelfish(peer))
      return;

    if (this.chain.options.spv && !this.servesPage(peer))
      return;

    if (this.chain.options.prune)
      return;

    let hash = await this.chain.findLocator(packet.locator);

    if (hash)
      hash = await this.chain.getNextHash(hash);

    const blocks = [];

    while (hash) {
      if (packet.stop && hash.equals(packet.stop))
        break;

      blocks.push(new InvItem(invTypes.BLOCK, hash));

      if (blocks.length === 500) {
        peer.hashContinue = hash;
        break;
      }

      hash = await this.chain.getNextHash(hash);
    }

    peer.sendInv(blocks);
  }

  /**
   * Handle `getheaders` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {GetHeadersPacket} packet
   */

  async handleGetHeaders(peer, packet) {
    if (!this.chain.synced)
      return;

    if (this.isSelfish(peer))
      return;

    if (this.chain.options.spv && !this.servesPage(peer))
      return;

    if (this.chain.options.prune)
      return;

    let hash;
    if (packet.locator.length > 0) {
      hash = await this.chain.findLocator(packet.locator);

      // A peer on another chain gets no headers: from where its chain
      // left ours, it would ask for them again and again.
      const depth = await this.otherChainDepth(packet.locator, hash);
      if (depth !== -1 && !this.isManual(peer)) {
        this.logger.info(
          'Disconnecting peer on another chain: it meets ours %d blocks '
          + 'below our tip (%s).', depth, peer.hostname());
        this.dropOldChain(peer);
        return;
      }

      if (hash)
        hash = await this.chain.getNextHash(hash);
    } else {
      hash = packet.stop;
    }

    let entry;
    if (hash)
      entry = await this.chain.getEntry(hash);

    const headers = [];

    while (entry) {
      headers.push(entry.toHeaders());

      if (packet.stop && entry.hash.equals(packet.stop))
        break;

      if (headers.length === 2000)
        break;

      entry = await this.chain.getNext(entry);
    }

    peer.sendHeaders(headers);
  }

  /**
   * Handle `headers` packet from a given peer.
   * @method
   * @private
   * @param {Peer} peer
   * @param {HeadersPacket} packet
   * @returns {Promise}
   */

  async handleHeaders(peer, packet) {
    const unlock = await this.locker.lock();
    try {
      return await this._handleHeaders(peer, packet);
    } finally {
      unlock();
    }
  }

  /**
   * Handle `headers` packet from
   * a given peer without a lock.
   * @method
   * @private
   * @param {Peer} peer
   * @param {HeadersPacket} packet
   * @returns {Promise}
   */

  async _handleHeaders(peer, packet) {
    const headers = packet.items;

    if (!this.checkpoints)
      return;

    if (!this.syncing)
      return;

    if (!peer.loader)
      return;

    if (headers.length === 0)
      return;

    if (headers.length > 2000) {
      peer.increaseBan(100);
      return;
    }

    assert(this.headerChain.size > 0);

    let checkpoint = false;
    let node = null;

    for (const header of headers) {
      const last = this.headerChain.tail;
      const hash = header.hash();
      const height = last.height + 1;

      if (!header.verify()) {
        this.logger.warning(
          'Peer sent an invalid header (%s).',
          peer.hostname());
        peer.increaseBan(100);
        peer.destroy();
        return;
      }

      if (!header.prevBlock.equals(last.hash)) {
        this.logger.warning(
          'Peer sent a bad header chain (%s).',
          peer.hostname());
        peer.destroy();
        return;
      }

      node = new HeaderEntry(hash, height);

      if (node.height === this.headerTip.height) {
        if (!node.hash.equals(this.headerTip.hash)) {
          this.logger.warning(
            'Peer sent an invalid checkpoint (%s).',
            peer.hostname());
          peer.destroy();
          return;
        }
        checkpoint = true;
      }

      if (!this.headerNext)
        this.headerNext = node;

      this.headerChain.push(node);
      this.headerIndex.set(hash, node);
    }

    this.logger.debug(
      'Received %d headers from peer (%s).',
      headers.length,
      peer.hostname());

    // If we received a valid header
    // chain, consider this a "block".
    peer.blockTime = Date.now();

    // Request the blocks we just added.
    if (checkpoint) {
      this.headerChain.shift();
      this.requestHeaderBlocks();
      return;
    }

    // Request more headers.
    peer.sendGetHeaders([node.hash], this.headerTip.hash);
  }

  /**
   * Handle `sendheaders` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {SendHeadersPacket} packet
   * @returns {Promise}
   */

  async handleSendHeaders(peer, packet) {
    ;
  }

  /**
   * Handle `block` packet. Attempt to add to chain.
   * @method
   * @private
   * @param {Peer} peer
   * @param {BlockPacket} packet
   * @returns {Promise}
   */

  async handleBlock(peer, packet) {
    const flags = chainCommon.flags.DEFAULT_FLAGS;

    if (this.options.spv) {
      // An SPV pool only ever requests filtered blocks, but some peers
      // answer a filtered getdata with the full block. It holds all a
      // merkleblock would: check it and filter it here. One not asked for
      // is dropped, as with an unrequested merkleblock.
      const block = packet.block.toBlock
        ? packet.block.toBlock()
        : packet.block;

      if (peer.windowMap && peer.windowMap.has(block.hash())) {
        await this.handleWindowBlock(peer, block);
        return;
      }

      if (!peer.blockMap.has(block.hash())) {
        this.logger.warning(
          'Peer sent unsolicited block (%s).',
          peer.hostname());
        peer.destroy();
        return;
      }

      if (!block.verify()) {
        this.logger.warning(
          'Peer sent an invalid block (%s).',
          peer.hostname());
        peer.increaseBan(100);
        return;
      }

      // Ask this peer for no more than its full blocks can bear, and
      // prefer peers that filter.
      peer.sendsFullBlocks = true;
      addSize(peer.blockSizes, block.getSize());

      const merkle = MerkleBlock.fromBlock(block, this.spvFilter);
      const matches = new BufferSet(merkle.getTree().matches);
      merkle.txs = block.txs.filter(tx => matches.has(tx.hash()));

      await this.addBlock(peer, merkle, chainCommon.flags.VERIFY_NONE);
      if (this.relay)
        this.relay.removeBlock(block);
      await this.keepBlock(block);
      return;
    }

    await this.addBlock(peer, packet.block, flags);
  }

  /**
   * Attempt to add block to chain.
   * @method
   * @private
   * @param {Peer} peer
   * @param {Block} block
   * @returns {Promise}
   */

  async addBlock(peer, block, flags) {
    const hash = block.hash();
    const unlock = await this.locker.lock(hash);
    try {
      return await this._addBlock(peer, block, flags);
    } finally {
      unlock();
    }
  }

  /**
   * Attempt to add block to chain (without a lock).
   * @method
   * @private
   * @param {Peer} peer
   * @param {Block} block
   * @returns {Promise}
   */

  async _addBlock(peer, block, flags) {
    if (!this.syncing)
      return;

    const hash = block.hash();

    if (!this.resolveBlock(peer, hash)) {
      this.logger.warning(
        'Received unrequested block: %h (%s).',
        block.hash(), peer.hostname());
      peer.destroy();
      return;
    }

    peer.blockTime = Date.now();

    // An anchored chain's locator holds only blocks from the anchor on. A
    // peer that knows none of them answers from its genesis: it has none
    // of our chain (a Bitcoin Cash node, or one far behind), and every
    // block would be an orphan asking it again, in a loop.
    if (this.chain.options.anchor
        && block.prevBlock.equals(this.network.genesis.hash)) {
      this.logger.debug('Peer is not on our chain (%s).', peer.hostname());
      peer.destroy();
      return;
    }

    // Header chain blocks come from every peer, in any order.
    if (this.checkpoints) {
      await this.bufferHeaderBlock(peer, block, flags);
      return;
    }

    let entry;
    try {
      entry = await this.chain.add(block, flags, peer.id);
    } catch (err) {
      if (err.type === 'VerifyError') {
        peer.reject('block', err);
        this.logger.warning(err);
        return;
      }
      throw err;
    }

    // Block was orphaned.
    if (!entry) {
      // During a getblocks sync, peers send
      // their best tip frequently. We can grab
      // the height commitment from the coinbase.
      const height = block.getCoinbaseHeight();

      if (height !== -1) {
        peer.bestHash = hash;
        peer.bestHeight = height;
        this.resolveHeight(hash, height);
      }

      this.logger.debug('Peer sent an orphan block. Resolving.');

      await this.resolveOrphan(peer, hash);

      return;
    }

    if (this.chain.synced) {
      peer.bestHash = entry.hash;
      peer.bestHeight = entry.height;
      this.resolveHeight(entry.hash, entry.height);
      this.noteEntry(peer, entry);
    }

    this.logStatus(block);
  }

  /**
   * Hold a header chain block until it is next to connect, then connect
   * everything that is now in order.
   * @method
   * @private
   * @param {Peer} peer
   * @param {Block} block
   * @param {Number} flags
   * @returns {Promise}
   */

  async bufferHeaderBlock(peer, block, flags) {
    const hash = block.hash();

    // What waits here to connect, and what this peer sends.
    addSize(this.blockSizes, block.getSize());
    addSize(peer.blockSizes, block.getSize());

    // A peer that keeps delivering is not stalling, however deep its
    // queue: time its remaining requests from this delivery.
    const now = Date.now();

    for (const key of peer.blockMap.keys())
      peer.blockMap.set(key, now);

    if (!this.headerIndex.has(hash)) {
      // Requested for a header chain that has since been reset.
      this.logger.debug(
        'Dropping block from a previous header chain (%s).',
        peer.hostname());
      return;
    }

    this.blockBuffer.set(hash, {peer, block, flags});

    const unlock = await this.headerLock.lock();
    try {
      await this.connectHeaderBlocks();
    } finally {
      unlock();
    }

    this.requestHeaderBlocks();
  }

  /**
   * Connect buffered header chain blocks in header order.
   * @method
   * @private
   * @returns {Promise}
   */

  async connectHeaderBlocks() {
    while (this.checkpoints) {
      const node = this.headerChain.head;
      const item = node ? this.blockBuffer.get(node.hash) : null;

      if (!item)
        return;

      this.blockBuffer.delete(node.hash);

      let entry;
      try {
        entry = await this.chain.add(item.block, item.flags, item.peer.id);
      } catch (err) {
        if (err.type !== 'VerifyError')
          throw err;

        // The header is on the way to a checkpoint, so the body is bad:
        // drop the peer that sent it and fetch it elsewhere.
        item.peer.reject('block', err);
        this.logger.warning(err);
        item.peer.destroy();
        this.retryHeader(node);
        return;
      }

      if (!entry) {
        this.logger.warning(
          'Header chain block %h (%d) did not connect, resetting.',
          node.hash, node.height);
        this.resetChain();
        return;
      }

      this.logStatus(item.block);
      this.headerIndex.delete(node.hash);

      // Progress from any peer counts for the loader's stall timer.
      if (this.peers.load)
        this.peers.load.blockTime = Date.now();

      if (node.height !== this.headerTip.height) {
        this.headerChain.shift();
        continue;
      }

      // A checkpoint stays at the head to anchor the next headers.
      const loader = this.peers.load;

      if (node.height < this.network.lastCheckpoint) {
        this.logger.info(
          'Received checkpoint %h (%d).',
          node.hash, node.height);

        this.headerTip = this.getNextTip(node.height);

        if (loader)
          loader.sendGetHeaders([node.hash], this.headerTip.hash);

        return;
      }

      if (!loader) {
        this.clearHeaderChain();
        return;
      }

      this.logger.info(
        'Switching to getblocks (%s).',
        loader.hostname());

      await this.switchSync(loader, node.hash);
      return;
    }
  }

  /**
   * Switch to getblocks.
   * @method
   * @private
   * @param {Peer} peer
   * @param {Hash} hash
   * @returns {Promise}
   */

  async switchSync(peer, hash) {
    assert(this.checkpoints);

    this.clearHeaderChain();

    await this.getBlocks(peer, hash);
  }

  /**
   * Handle bad orphan.
   * @method
   * @private
   * @param {String} msg
   * @param {VerifyError} err
   * @param {Number} id
   */

  handleBadOrphan(msg, err, id) {
    const peer = this.peers.find(id);

    if (!peer) {
      this.logger.warning(
        'Could not find offending peer for orphan: %h (%d).',
        err.hash, id);
      return;
    }

    this.logger.debug(
      'Punishing peer for sending a bad orphan (%s).',
      peer.hostname());

    // Punish the original peer who sent this.
    peer.reject(msg, err);
  }

  /**
   * Log sync status.
   * @private
   * @param {Block} block
   */

  logStatus(block) {
    if (this.chain.height % 20 === 0) {
      this.logger.debug('Status:'
        + ' time=%s height=%d progress=%s'
        + ' orphans=%d active=%d'
        + ' target=%s peers=%d',
        util.date(block.time),
        this.chain.height,
        (this.chain.getProgress() * 100).toFixed(2) + '%',
        this.chain.orphanMap.size,
        this.blockMap.size,
        block.bits,
        this.peers.size());
    }

    if (this.chain.height % 2000 === 0) {
      this.logger.info(
        'Received 2000 more blocks (height=%d, hash=%h).',
        this.chain.height,
        block.hash());
    }
  }

  /**
   * Handle a transaction. Attempt to add to mempool.
   * @method
   * @private
   * @param {Peer} peer
   * @param {TXPacket} packet
   * @returns {Promise}
   */

  async handleTX(peer, packet) {
    const hash = packet.tx.hash();
    const unlock = await this.locker.lock(hash);
    try {
      return await this._handleTX(peer, packet);
    } finally {
      unlock();
    }
  }

  /**
   * Handle a transaction. Attempt to add to mempool (without a lock).
   * @method
   * @private
   * @param {Peer} peer
   * @param {TXPacket} packet
   * @returns {Promise}
   */

  async _handleTX(peer, packet) {
    const tx = packet.tx;
    const hash = tx.hash();
    const flags = chainCommon.flags.VERIFY_NONE;
    const block = peer.merkleBlock;

    if (block) {
      assert(peer.merkleMatches > 0);
      assert(peer.merkleMap);

      if (block.hasTX(hash)) {
        if (peer.merkleMap.has(hash)) {
          this.logger.warning(
            'Peer sent duplicate merkle tx: %h (%s).',
            tx.hash(), peer.hostname());
          peer.increaseBan(100);
          return;
        }

        peer.merkleMap.add(hash);

        block.txs.push(tx);

        if (--peer.merkleMatches === 0) {
          peer.merkleBlock = null;
          peer.merkleTime = -1;
          peer.merkleMatches = 0;
          peer.merkleMap = null;
          await this._addBlock(peer, block, flags);
        }

        return;
      }
    }

    if (!this.resolveTX(peer, hash)) {
      this.logger.warning(
        'Peer sent unrequested tx: %h (%s).',
        tx.hash(), peer.hostname());
      peer.destroy();
      return;
    }

    if (!this.mempool) {
      if (!this.relay) {
        this.emit('tx', tx);
        return;
      }

      this.relayTX(peer, tx);

      // Ours, by our own filter: for the wallet.
      if (tx.isWatched(this.spvFilter))
        this.emit('tx', tx);
      return;
    }

    let missing;
    try {
      missing = await this.mempool.addTX(tx, peer.id);
    } catch (err) {
      if (err.type === 'VerifyError') {
        peer.reject('tx', err);
        this.logger.info(err);
        return;
      }
      throw err;
    }

    if (missing && missing.length > 0) {
      this.logger.debug(
        'Requesting %d missing transactions (%s).',
        missing.length, peer.hostname());

      this.ensureTX(peer, missing);
    }
  }

  /**
   * Handle peer reject event.
   * @method
   * @private
   * @param {Peer} peer
   * @param {RejectPacket} packet
   */

  async handleReject(peer, packet) {
    this.logger.warning(
      'Received reject (%s): msg=%s code=%s reason=%s hash=%h.',
      peer.hostname(),
      packet.message,
      packet.getCode(),
      packet.reason,
      packet.hash);

    if (!packet.hash)
      return;

    const entry = this.invMap.get(packet.hash);

    if (!entry)
      return;

    entry.handleReject(peer);
  }

  /**
   * Handle `mempool` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {MempoolPacket} packet
   */

  async handleMempool(peer, packet) {
    if (!this.mempool) {
      if (this.relay && this.servesPage(peer) && this.chain.synced) {
        peer.queueInv(this.relay.toArray()
          .filter(tx => !peer.spvFilter || tx.isWatched(peer.spvFilter))
          .map(tx => new InvItem(invTypes.TX, tx.hash())));
      }
      return;
    }

    if (!this.chain.synced)
      return;

    if (this.options.selfish)
      return;

    if (!this.options.bip37) {
      this.logger.debug(
        'Peer requested mempool without bip37 enabled (%s).',
        peer.hostname());
      peer.destroy();
      return;
    }

    const items = [];

    // A peer with a filter gets only what matches it (BIP 37), as for
    // transactions announced to it.
    for (const [hash, entry] of this.mempool.map) {
      if (peer.spvFilter && !entry.tx.isWatched(peer.spvFilter))
        continue;
      items.push(new InvItem(invTypes.TX, hash));
    }

    this.logger.debug(
      'Sending mempool snapshot (%s).',
      peer.hostname());

    peer.queueInv(items);
  }

  /**
   * Handle `filterload` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {FilterLoadPacket} packet
   */

  async handleFilterLoad(peer, packet) {
    ;
  }

  /**
   * Handle `filteradd` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {FilterAddPacket} packet
   */

  async handleFilterAdd(peer, packet) {
    ;
  }

  /**
   * Handle `filterclear` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {FilterClearPacket} packet
   */

  async handleFilterClear(peer, packet) {
    ;
  }

  /**
   * Handle `merkleblock` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {MerkleBlockPacket} block
   */

  async handleMerkleBlock(peer, packet) {
    const hash = packet.block.hash();
    const unlock = await this.locker.lock(hash);
    try {
      return await this._handleMerkleBlock(peer, packet);
    } finally {
      unlock();
    }
  }

  /**
   * Handle `merkleblock` packet (without a lock).
   * @method
   * @private
   * @param {Peer} peer
   * @param {MerkleBlockPacket} block
   */

  async _handleMerkleBlock(peer, packet) {
    if (!this.syncing)
      return;

    // Potential DoS.
    if (!this.options.spv) {
      this.logger.warning(
        'Peer sent unsolicited merkleblock (%s).',
        peer.hostname());
      peer.increaseBan(100);
      return;
    }

    const block = packet.block;
    const hash = block.hash();

    if (!peer.blockMap.has(hash)) {
      this.logger.warning(
        'Peer sent an unrequested merkleblock (%s).',
        peer.hostname());
      peer.destroy();
      return;
    }

    if (peer.merkleBlock) {
      this.logger.warning(
        'Peer sent a merkleblock prematurely (%s).',
        peer.hostname());
      peer.increaseBan(100);
      return;
    }

    if (!block.verify()) {
      this.logger.warning(
        'Peer sent an invalid merkleblock (%s).',
        peer.hostname());
      peer.increaseBan(100);
      return;
    }

    const tree = block.getTree();

    if (tree.matches.length === 0) {
      const flags = chainCommon.flags.VERIFY_NONE;
      await this._addBlock(peer, block, flags);
      return;
    }

    peer.merkleBlock = block;
    peer.merkleTime = Date.now();
    peer.merkleMatches = tree.matches.length;
    peer.merkleMap = new BufferSet();
  }

  /**
   * Handle `sendcmpct` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {FeeFilterPacket} packet
   */

  async handleFeeFilter(peer, packet) {
    ;
  }

  /**
   * Handle `sendcmpct` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {SendCmpctPacket} packet
   */

  async handleSendCmpct(peer, packet) {
    ;
  }

  /**
   * Handle `cmpctblock` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {CompactBlockPacket} packet
   */

  async handleCmpctBlock(peer, packet) {
    const block = packet.block;
    const hash = block.hash();

    if (!this.syncing)
      return;

    if (!this.options.compact) {
      this.logger.info(
        'Peer sent unsolicited cmpctblock (%s).',
        peer.hostname());
      this.destroy();
      return;
    }

    if (!peer.hasCompactSupport() || !peer.hasCompact()) {
      this.logger.info(
        'Peer sent unsolicited cmpctblock (%s).',
        peer.hostname());
      this.destroy();
      return;
    }

    await this.noteBlock(peer, hash);

    if (peer.compactBlocks.has(hash)) {
      this.logger.debug(
        'Peer sent us a duplicate compact block (%s).',
        peer.hostname());
      return;
    }

    if (this.compactBlocks.has(hash)) {
      this.logger.debug(
        'Already waiting for compact block %h (%s).',
        hash, peer.hostname());
      return;
    }

    if (!peer.blockMap.has(hash)) {
      if (this.options.blockMode !== 1) {
        this.logger.warning(
          'Peer sent us an unrequested compact block (%s).',
          peer.hostname());
        peer.destroy();
        return;
      }
      peer.blockMap.set(hash, Date.now());
      assert(!this.blockMap.has(hash));
      this.blockMap.add(hash);
    }

    if (!this.mempool) {
      this.logger.warning('Requesting compact blocks without a mempool!');
      return;
    }

    if (!block.verify()) {
      this.logger.debug(
        'Peer sent an invalid compact block (%s).',
        peer.hostname());
      peer.increaseBan(100);
      return;
    }

    let result;
    try {
      result = block.init();
    } catch (e) {
      this.logger.debug(
        'Peer sent an invalid compact block (%s).',
        peer.hostname());
      peer.increaseBan(100);
      return;
    }

    if (!result) {
      this.logger.warning(
        'Siphash collision for %h. Requesting full block (%s).',
        block.hash(), peer.hostname());
      peer.getFullBlock(hash);
      peer.increaseBan(10);
      return;
    }

    const full = block.fillMempool(this.mempool);

    if (full) {
      this.logger.debug(
        'Received full compact block %h (%s).',
        block.hash(), peer.hostname());
      const flags = chainCommon.flags.VERIFY_BODY;
      await this.addBlock(peer, block.toBlock(), flags);
      return;
    }

    if (peer.compactBlocks.size >= 15) {
      this.logger.warning('Compact block DoS attempt (%s).', peer.hostname());
      peer.destroy();
      return;
    }

    block.now = Date.now();

    assert(!peer.compactBlocks.has(hash));
    peer.compactBlocks.set(hash, block);

    this.compactBlocks.add(hash);

    this.logger.debug(
      'Received non-full compact block %h tx=%d/%d (%s).',
      block.hash(), block.count, block.totalTX, peer.hostname());

    peer.send(new packets.GetBlockTxnPacket(block.toRequest()));
  }

  /**
   * Handle `getblocktxn` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {GetBlockTxnPacket} packet
   */

  async handleGetBlockTxn(peer, packet) {
    const req = packet.request;

    if (this.chain.options.spv)
      return;

    if (this.chain.options.prune)
      return;

    if (this.options.selfish)
      return;

    const item = new InvItem(invTypes.BLOCK, req.hash);

    const block = await this.getItem(peer, item);

    if (!block) {
      this.logger.debug(
        'Peer sent getblocktxn for non-existent block (%s).',
        peer.hostname());
      peer.increaseBan(100);
      return;
    }

    const height = await this.chain.getHeight(req.hash);

    if (height < this.chain.tip.height - 15) {
      this.logger.debug(
        'Peer sent a getblocktxn for a block > 15 deep (%s)',
        peer.hostname());
      return;
    }

    this.logger.debug(
      'Sending blocktxn for %h to peer (%s).',
      block.hash(),
      peer.hostname());

    const res = BIP152.TXResponse.fromBlock(block, req);

    peer.send(new packets.BlockTxnPacket(res));
  }

  /**
   * Handle `blocktxn` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {BlockTxnPacket} packet
   */

  async handleBlockTxn(peer, packet) {
    const res = packet.response;
    const block = peer.compactBlocks.get(res.hash);
    const flags = chainCommon.flags.VERIFY_BODY;

    if (!block) {
      this.logger.debug(
        'Peer sent unsolicited blocktxn (%s).',
        peer.hostname());
      return;
    }

    peer.compactBlocks.delete(res.hash);

    assert(this.compactBlocks.has(res.hash));
    this.compactBlocks.delete(res.hash);

    if (!block.fillMissing(res)) {
      this.logger.warning(
        'Peer sent non-full blocktxn for %h. Requesting full block (%s).',
        block.hash(),
        peer.hostname());
      peer.getFullBlock(res.hash);
      peer.increaseBan(10);
      return;
    }

    this.logger.debug(
      'Filled compact block %h (%s).',
      block.hash(), peer.hostname());

    await this.addBlock(peer, block.toBlock(), flags);
  }

  /**
   * Inbound peers, over TCP and over WebTransport.
   * @returns {Object} {tcp, webTransport}
   */

  inboundCounts() {
    let webTransport = 0;
    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (!peer.outbound && peer.socket && peer.socket.webTransport)
        webTransport += 1;
    }
    return {tcp: this.peers.inbound - webTransport, webTransport};
  }

  /**
   * Our WebTransport endpoint, as `wtaddr` carries it: none without a
   * listener or an address to name.
   * @returns {WTAddr|null}
   */

  getLocalWTAddr() {
    if (!this.wt || !this.wt.current)
      return null;

    const host = this.options.wtHost || this.options.publicHost;

    if (!host || host === '0.0.0.0')
      return null;

    const addr = NetAddress.fromHost(host, this.options.wtPort, this.network);
    addr.services = this.options.services;

    return new WTAddr(addr, this.wt.getHashes().map(({hash, notAfter}) => ({
      hash,
      notAfter: Math.floor(notAfter / 1000)
    })));
  }

  /**
   * Tell every peer our WebTransport endpoint, as its hashes change.
   */

  announceWTAddr() {
    const wtaddr = this.getLocalWTAddr();

    if (!wtaddr)
      return;

    const data = WTAddr.encode([wtaddr]);

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (peer.handshake)
        peer.send(new packets.UnknownPacket('wtaddr', data));
    }
  }

  /**
   * Handle `getwtaddr`: the WebTransport endpoints we know, ours first.
   * @private
   * @param {Peer} peer
   */

  handleGetWTAddr(peer) {
    if (this.options.selfish || peer.sentWTAddr)
      return;

    peer.sentWTAddr = true;

    const local = this.getLocalWTAddr();
    const items = local ? [local] : [];

    for (const entry of this.wtHosts.toArray()) {
      if (items.length === MAX_WTADDR)
        break;

      if (local && entry.addr.hostname === local.addr.hostname)
        continue;

      items.push(entry);
    }

    if (items.length === 0)
      return;

    peer.send(new packets.UnknownPacket('wtaddr', WTAddr.encode(items)));
  }

  /**
   * Handle `wtaddr`: keep the endpoints, and a page dials them.
   * @private
   * @param {Peer} peer
   * @param {Buffer} data
   */

  handleWTAddr(peer, data) {
    let items;
    try {
      items = WTAddr.decode(data);
    } catch (e) {
      this.logger.debug('Bad wtaddr (%s): %s.', peer.hostname(), e.message);
      this.discourage(peer);
      return;
    }

    // Local addresses only among regtest's nodes, all on one machine.
    const local = this.network.type === 'regtest';

    let added = 0;
    for (const entry of items) {
      if (!entry.addr.isRoutable() && !local)
        continue;

      if (this.wtHosts.add(entry))
        added += 1;
    }

    this.logger.debug('Received %d wtaddrs, %d new (%s).',
      items.length, added, peer.hostname());

    if (!this.options.webTransport)
      return;

    if (added > 0)
      this.saveWTHosts();

    // A seed by domain is asked and left, as a DNS seed: once it named
    // nodes to dial by hash (it among them, if it has such a port).
    if (this.isWTDomainSeed(peer) && this.hasWTHost()) {
      this.logger.debug('Leaving WebTransport seed (%s).', peer.hostname());
      peer.destroy();
    }

    if (added > 0)
      this.fillOutbound();
  }

  /**
   * Add a WebTransport seed: a domain name and port, dialed with no
   * hashes; or an address and port with its certificate hashes.
   * @param {Object} seed - {host, port, hashes: [hex]}.
   */

  addWTSeed({host, port, hashes}) {
    if (hashes.length === 0) {
      this.wtDomainSeeds.push({
        addr: domainAddress(host, port, this.wtDomainSeeds.length,
          this.options.getRequiredServices()),
        lastAttempt: 0
      });
      return;
    }

    const addr = NetAddress.fromHost(host, port, this.network);
    addr.services = this.options.getRequiredServices();

    // A seed list names no expiry: as long as a certificate may live.
    const notAfter = util.now() + Math.floor(CERT_LIFETIME / 1000);

    this.wtHosts.add(new WTAddr(addr, hashes.map(hash => ({hash, notAfter}))));
  }

  /**
   * A WebTransport endpoint to dial, not tried in the last minute.
   * @returns {NetAddress|null}
   */

  getWTHost() {
    const services = this.options.getRequiredServices();
    const now = util.now();

    for (const entry of this.wtHosts.toArray(now)) {
      const {addr} = entry;

      if (this.peers.has(addr.hostname) || this.oldChain.has(addr.hostname))
        continue;

      if (!addr.hasServices(services))
        continue;

      if (this.hosts.isBanned(addr.host) || this.isDiscouraged(addr.host))
        continue;

      if (now - entry.lastAttempt < WT_REDIAL_INTERVAL)
        continue;

      entry.lastAttempt = now;

      return addr;
    }

    // The seeds, as DNS seeds: only with no peer at all to ask. A peer
    // already answered getwtaddr with what it knows.
    if (this.peers.outbound > 0)
      return null;

    for (const seed of this.wtDomainSeeds) {
      if (this.peers.has(seed.addr.hostname))
        continue;

      if (now - seed.lastAttempt < WT_REDIAL_INTERVAL)
        continue;

      seed.lastAttempt = now;

      return seed.addr;
    }

    return null;
  }

  /**
   * Whether a known WebTransport node is left to dial.
   * @returns {Boolean}
   */

  hasWTHost() {
    for (const {addr} of this.wtHosts.toArray()) {
      if (!this.peers.has(addr.hostname))
        return true;
    }
    return false;
  }

  isWTDomainSeed(peer) {
    return this.wtDomainSeeds.some(seed => seed.addr === peer.address);
  }

  /**
   * Load the WebTransport endpoints a page kept from before.
   * @returns {Promise}
   */

  async loadWTHosts() {
    const store = this.options.wtStore;

    if (!store)
      return;

    let items = [];
    try {
      const data = await store.load();
      if (data)
        items = WTAddr.decode(data);
    } catch (e) {
      this.logger.warning('Could not load WebTransport nodes: %s.',
        e.message);
    }

    for (const entry of items)
      this.wtHosts.add(entry);

    this.logger.info('Loaded %d WebTransport nodes.', this.wtHosts.size);
  }

  /**
   * Keep the WebTransport endpoints for the next start.
   */

  saveWTHosts() {
    const store = this.options.wtStore;

    if (!store)
      return;

    const items = this.wtHosts.toArray().slice(-MAX_WTADDR);

    Promise.resolve(store.save(WTAddr.encode(items))).catch((e) => {
      this.logger.warning('Could not save WebTransport nodes: %s.',
        e.message);
    });
  }

  /**
   * Dial a WebTransport endpoint by the hashes it announced.
   * @param {Number} port
   * @param {String} host
   * @returns {WebTransportSocket}
   */

  dialWebTransport(port, host) {
    const entry = this.wtHosts.get(IP.toHostname(host, port));
    const hashes = entry ? entry.validHashes() : [];

    return connectWebTransport(this.options.webTransport, host, port, hashes);
  }

  /**
   * Whether a peer is a page connected to us, a full node, over
   * WebTransport.
   * @param {Peer} peer
   * @returns {Boolean}
   */

  isPagePeer(peer) {
    return !peer.outbound && !peer.rtc
      && Boolean(peer.socket && peer.socket.webTransport);
  }

  /**
   * Whether a peer is a bcash full node, which passes on pages' records.
   * @param {Peer} peer
   * @returns {Boolean}
   */

  isRTCRelay(peer) {
    return peer.handshake && !peer.rtc && !this.isPagePeer(peer)
      && (peer.services & services.NETWORK) !== 0
      && (peer.services & services.PAGES) !== 0
      && typeof peer.agent === 'string'
      && peer.agent.startsWith('/bcash:');
  }

  /**
   * Our outbound peers that pass pages' records on, or say they do and
   * have yet to answer.
   * @private
   * @returns {Number}
   */

  pagesOutbound() {
    let count = 0;
    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (!peer.outbound || peer.rtc)
        continue;
      if (peer.handshake ? this.isRTCRelay(peer)
        : (peer.address.services & services.PAGES) !== 0) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * A host to dial that says it passes pages' records on, one of those not
   * tried in ten minutes, at random.
   * @private
   * @returns {NetAddress|null}
   */

  getPagesHost() {
    const want = services.NETWORK | services.PAGES;
    const now = this.network.now();
    const hosts = [];

    for (const entry of this.hosts.map.values()) {
      const addr = entry.addr;

      if (!addr.hasServices(want) || !addr.isValid())
        continue;

      if (this.peers.has(addr.hostname) || this.oldChain.has(addr.hostname))
        continue;

      if (now - entry.lastAttempt < 600)
        continue;

      if (this.hosts.isBanned(addr.host) || this.isDiscouraged(addr.host))
        continue;

      hosts.push(addr);
    }

    if (hosts.length === 0)
      return null;

    return hosts[Math.floor(Math.random() * hosts.length)];
  }

  /**
   * Send a WebRTC message.
   * @param {Peer} peer
   * @param {String} cmd
   * @param {Buffer} data
   */

  sendRTC(peer, cmd, data) {
    peer.send(new packets.UnknownPacket(cmd, data));
  }

  /**
   * Handle `rtcconfig`, at a page: the node introduces pages, and has
   * STUN at a port, if not 0.
   * @private
   * @param {Peer} peer
   * @param {Buffer} data
   */

  handleRTCConfig(peer, data) {
    if (!this.rtc || !peer.outbound || peer.rtc || data.length < 2)
      return;

    peer.rtcStun = data.readUInt16LE(0);

    this.rtc.handleConfig(peer);
  }

  /**
   * Handle `rtcannounce`, at a full node: a page here accepts WebRTC
   * connections. Its record gets our certificate hashes, and goes to
   * the bcash nodes we know.
   * @private
   * @param {Peer} peer
   * @param {Buffer} data
   */

  handleRTCAnnounce(peer, data) {
    // A page peer, who it is: for the page peers we introduce it to.
    if (this.rtc && peer.rtc) {
      let record;
      try {
        record = RTCRecord.decode(data);
      } catch (e) {
        peer.increaseBan(10);
        return;
      }

      if (record.verify() && record.isFresh()
          && peer.rtcKey && record.key.equals(peer.rtcKey)) {
        peer.rtcRecord = record;
      }
      return;
    }

    if (this.options.spv || !this.isPagePeer(peer))
      return;

    let record;
    try {
      record = RTCRecord.decode(data);
    } catch (e) {
      this.logger.debug('Bad rtcannounce (%s): %s.',
        peer.hostname(), e.message);
      this.discourage(peer);
      return;
    }

    const local = this.getLocalWTAddr();

    if (!local)
      return;

    if (!record.verify() || !record.isFresh()) {
      this.logger.debug('Invalid rtcannounce (%s).', peer.hostname());
      this.discourage(peer);
      return;
    }

    // It must name us, as a page reached us.
    if (record.hostname !== local.addr.hostname) {
      this.logger.debug('rtcannounce names %s, not us (%s).',
        record.hostname, peer.hostname());
      return;
    }

    record.hashes = local.hashes.slice(0, 3);

    // One key a connection.
    if (peer.rtcKey)
      this.rtcPages.delete(peer.rtcKey.toString('hex'));

    peer.rtcKey = record.key;
    this.rtcPages.set(record.id, peer);

    this.logger.debug('Page %s announced for WebRTC (%s).',
      record.id.slice(0, 16), peer.hostname());

    // Others can dial us, to reach it, only at an address that routes.
    const regtest = this.network.type === 'regtest';

    if (!record.isRoutable() && !regtest)
      return;

    if (this.rtcRecords.add(record))
      this.relayRTCRecords([record], peer);
  }

  /**
   * Pass records on to the bcash nodes we know, but one.
   * @private
   * @param {RTCRecord[]} records
   * @param {Peer} from
   */

  relayRTCRecords(records, from) {
    const data = RTCRecord.encodeList(records.slice(0, MAX_RTCADDR));

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (peer !== from && this.isRTCRelay(peer))
        this.sendRTC(peer, 'rtcaddr', data);
    }
  }

  /**
   * Handle `rtcaddr`: pages' records. A full node keeps the new ones and
   * passes them on; a page dials one.
   * @private
   * @param {Peer} peer
   * @param {Buffer} data
   */

  handleRTCAddr(peer, data) {
    if (this.options.spv) {
      if (!this.rtc || (!peer.rtc && !peer.outbound))
        return;
    } else if (!this.isRTCRelay(peer)) {
      return;
    }

    let records;
    try {
      records = RTCRecord.decodeList(data);
    } catch (e) {
      this.logger.debug('Bad rtcaddr (%s): %s.', peer.hostname(), e.message);
      this.discourage(peer);
      return;
    }

    if (this.rtc) {
      this.rtc.handleRecords(records, peer.rtc ? peer : null);
      return;
    }

    const local = this.network.type === 'regtest';
    const added = [];

    for (const record of records) {
      if (record.hashes.length === 0)
        continue;

      if (!record.isRoutable() && !local)
        continue;

      if (!record.isFresh() || !record.verify())
        continue;

      if (this.rtcRecords.add(record))
        added.push(record);
    }

    this.logger.debug('Received %d rtcaddrs, %d new (%s).',
      records.length, added.length, peer.hostname());

    if (added.length > 0)
      this.relayRTCRecords(added, peer);
  }

  /**
   * Handle `getrtcaddr`, at a full node: the records we know, but the
   * page's own, every ten seconds at most.
   * @private
   * @param {Peer} peer
   */

  handleGetRTCAddr(peer) {
    const now = Date.now();

    // A page, to a page peer: its other page peers.
    if (this.rtc && peer.rtc) {
      if (peer.lastGetRTCAddr && now - peer.lastGetRTCAddr < 10000)
        return;

      peer.lastGetRTCAddr = now;

      const records = [];
      for (let p = this.peers.head(); p; p = p.next) {
        if (p !== peer && p.rtc && p.handshake && p.rtcRecord
            && p.rtcRecord.isFresh() && records.length < MAX_RTCADDR) {
          records.push(p.rtcRecord);
        }
      }

      if (records.length > 0)
        this.sendRTC(peer, 'rtcaddr', RTCRecord.encodeList(records));
      return;
    }

    if (this.options.spv || !this.isPagePeer(peer))
      return;

    if (peer.lastGetRTCAddr && now - peer.lastGetRTCAddr < 10000)
      return;

    peer.lastGetRTCAddr = now;

    const own = peer.rtcKey ? peer.rtcKey.toString('hex') : null;
    const records = this.rtcRecords.toArray()
      .filter(record => record.id !== own)
      .slice(0, MAX_RTCADDR);

    if (records.length > 0)
      this.sendRTC(peer, 'rtcaddr', RTCRecord.encodeList(records));
  }

  /**
   * Handle `rtcsignal`. A full node passes it to the page it is for, if
   * connected to us; a page answers it.
   * @private
   * @param {Peer} peer
   * @param {Buffer} data
   */

  handleRTCSignal(peer, data) {
    if (peer.rtc && !this.rtc)
      return;

    let signal;
    try {
      signal = RTCSignal.decode(data);
    } catch (e) {
      this.logger.debug('Bad rtcsignal (%s): %s.', peer.hostname(), e.message);
      this.discourage(peer);
      return;
    }

    if (!signal.isFresh())
      return;

    if (!signal.verify()) {
      this.logger.debug('Invalid rtcsignal (%s).', peer.hostname());
      this.discourage(peer);
      return;
    }

    if (this.rtc) {
      // For us, from a node or a page peer that carried it.
      if (signal.to.equals(this.rtc.key)) {
        if (peer.outbound || peer.rtc)
          this.rtc.handleSignal(peer, signal);
        return;
      }

      // For a page peer of ours, from another: passed on, one hop.
      if (!peer.rtc || !this.takeRTCSignal(peer))
        return;

      for (let p = this.peers.head(); p; p = p.next) {
        if (p !== peer && p.rtc && p.handshake && p.rtcKey
            && p.rtcKey.equals(signal.to)) {
          this.sendRTC(p, 'rtcsignal', data);
          break;
        }
      }
      return;
    }

    if (this.options.spv || !this.isPagePeer(peer))
      return;

    if (!this.takeRTCSignal(peer))
      return;

    const from = signal.from.toString('hex');
    const to = signal.to.toString('hex');

    // The way back to its sender, which the signature proves.
    if (!this.rtcSenders.has(from) && this.rtcSenders.size >= 1000)
      this.rtcSenders.delete(this.rtcSenders.keys().next().value);
    this.rtcSenders.set(from, peer);

    const target = this.rtcPages.get(to) || this.rtcSenders.get(to);

    if (!target || target === peer || target.destroyed)
      return;

    this.sendRTC(target, 'rtcsignal', data);
  }

  /**
   * Whether a peer may have another signal carried: pages signal a few
   * times a connection, so 30 at once, then 1 a second.
   * @private
   * @param {Peer} peer
   * @returns {Boolean}
   */

  takeRTCSignal(peer) {
    const now = Date.now();
    const bucket = peer.rtcBucket || {left: 30, time: now};
    bucket.left = Math.min(30, bucket.left + (now - bucket.time) / 1000);
    bucket.time = now;
    peer.rtcBucket = bucket;

    if (bucket.left < 1)
      return false;

    bucket.left -= 1;

    return true;
  }

  /**
   * Find, or dial, the home node a page's record names, to signal it.
   * @param {RTCRecord} record
   * @returns {Peer|null}
   */

  getRTCHome(record) {
    const existing = this.peers.get(record.hostname);

    if (existing)
      return existing.outbound && !existing.rtc ? existing : null;

    const addr = NetAddress.fromHost(record.host, record.port, this.network);
    addr.services = this.options.getRequiredServices();

    this.wtHosts.add(new WTAddr(addr, record.hashes));

    const peer = this.createOutbound(addr);

    this.peers.add(peer);

    this.emit('peer', peer);

    return peer;
  }

  /**
   * Take a page over an open data channel as a peer.
   * @param {DataChannelSocket} socket
   * @param {Boolean} outbound - Whether we dialed it.
   */

  addRTCPeer(socket, outbound) {
    if (!this.opened || this.peers.has(IP.toHostname(socket.remoteAddress,
      socket.remotePort))) {
      socket.destroy();
      return;
    }

    let peer;

    if (outbound) {
      peer = new Peer(this.options);
      peer.address = NetAddress.fromSocket(socket, this.network);
      peer.outbound = true;
      peer.connected = false;
      peer._bind(socket);
    } else {
      peer = Peer.fromInbound(this.options, socket);
    }

    peer.rtc = true;
    peer.rtcKey = socket.rtcKey;
    peer.requireNetwork = false;

    this.bindPeer(peer);

    this.logger.info('Added WebRTC peer (%s).', peer.hostname());

    this.peers.add(peer);

    peer.tryOpen();

    if (outbound)
      socket.open();

    this.emit('peer', peer);
  }

  /**
   * Forget what we kept of a peer for WebRTC, as it closes.
   * @private
   * @param {Peer} peer
   */

  forgetRTCPeer(peer) {
    if (peer.rtcKey) {
      const id = peer.rtcKey.toString('hex');
      if (this.rtcPages.get(id) === peer) {
        this.rtcPages.delete(id);
        // It can't be reached through us now.
        this.rtcRecords.map.delete(id);
      }
    }

    for (const [id, sender] of this.rtcSenders) {
      if (sender === peer)
        this.rtcSenders.delete(id);
    }

    if (this.rtc)
      this.rtc.handleClose(peer);
  }

  /**
   * Pass on an unconfirmed transaction we heard: to our page peers whose
   * filters match it, and to our full nodes, which check it. We cannot:
   * only that it is well formed.
   * @private
   * @param {Peer} from
   * @param {TX} tx
   */

  relayTX(from, tx) {
    if (tx.isCoinbase() || !tx.isSane())
      return;

    if (!this.relay.add(tx))
      return;

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (peer !== from)
        peer.announceTX(tx);
    }
  }

  /**
   * Whether we serve a peer nothing: an SPV node is selfish, but a page
   * with a window serves its page peers.
   * @param {Peer} peer
   * @returns {Boolean}
   */

  isSelfish(peer) {
    return this.options.selfish && !this.servesPage(peer);
  }

  /**
   * Whether we, a page with a window, serve a peer, another page.
   * @param {Peer} peer
   * @returns {Boolean}
   */

  servesPage(peer) {
    return Boolean(this.window && peer.rtc);
  }

  /**
   * Whether a page peer told us it holds blocks to sync from.
   * @param {Peer} peer
   * @returns {Boolean}
   */

  hasBlockRange(peer) {
    return Boolean(peer.rtc && peer.handshake && peer.blockRange
      && peer.blockRange.high >= 0);
  }

  /**
   * Tell a page peer the blocks we hold whole: lowest and highest height.
   * @param {Peer} peer
   */

  sendBlockRange(peer) {
    const data = Buffer.alloc(8);
    data.writeInt32LE(this.window.low(), 0);
    data.writeInt32LE(this.window.high(), 4);
    this.sendRTC(peer, 'blockrange', data);
  }

  /**
   * Handle `blockrange`, from a page peer: the blocks it holds. With no
   * one to sync from, we sync from it.
   * @private
   * @param {Peer} peer
   * @param {Buffer} data
   */

  handleBlockRange(peer, data) {
    if (!peer.rtc || data.length !== 8)
      return;

    const low = data.readInt32LE(0);
    const high = data.readInt32LE(4);

    if (high < low)
      return;

    const first = !peer.blockRange;
    peer.blockRange = {low, high};

    if (high < 0 || !first || !this.syncing)
      return;

    if (!this.peers.load) {
      this.logger.info('Syncing from page peer (%s).', peer.hostname());
      this.setLoader(peer);
      return;
    }

    if (this.chain.synced)
      this.sendSync(peer);
  }

  /**
   * Store a window block in the chain's database.
   * @private
   * @param {Number} height
   * @param {Hash} hash
   * @param {Buffer} raw
   */

  storeWindowBlock(height, hash, raw) {
    const value = Buffer.allocUnsafe(4 + raw.length);
    value.writeUInt32LE(height, 0);
    raw.copy(value, 4);

    this.chain.db.db.put(chainLayout.w.encode(hash), value)
      .catch(err => this.emit('error', err));
  }

  /**
   * Load the window blocks stored at the last run: those our chain still
   * has, at their heights, among its newest. The rest are dropped.
   * @private
   * @returns {Promise}
   */

  async loadWindow() {
    const db = this.chain.db.db;
    const items = await db.range({
      gte: chainLayout.w.min(),
      lte: chainLayout.w.max(),
      values: true
    });

    // Newest first, so the window keeps the newest if the limits shrank.
    const stored = [];
    for (const {key, value} of items) {
      const [hash] = chainLayout.w.decode(key);
      stored.push({hash, height: value.readUInt32LE(0), raw: value.slice(4)});
    }
    stored.sort((a, b) => b.height - a.height);

    let kept = 0;

    for (const {hash, height, raw} of stored) {
      const entry = await this.chain.getEntry(hash);

      const ok = entry && entry.height === height
        && height > this.chain.height - this.window.maxBlocks
        && await this.chain.isMainChain(entry)
        && !this.window.isFullBelow(height)
        && this.window.add(height, hash, raw);

      if (ok) {
        kept += 1;
        continue;
      }

      await db.del(chainLayout.w.encode(hash));
    }

    if (stored.length > 0) {
      this.logger.info('Loaded %d of %d stored window blocks.',
        kept, stored.length);
    }
  }

  /**
   * Keep a block whole, if among our chain's newest.
   * @private
   * @param {Block} block
   * @returns {Promise}
   */

  async keepBlock(block) {
    if (!this.window)
      return;

    const hash = block.hash();
    const entry = await this.chain.getEntry(hash);

    if (!entry || !await this.chain.isMainChain(entry))
      return;

    if (entry.height <= this.chain.height - this.window.maxBlocks)
      return;

    const raw = block.toRaw();

    if (!this.window.add(entry.height, hash, raw))
      return;

    this.storeWindowBlock(entry.height, hash, raw);
    this.emit('window', this.window);

    // Our page peers: the new block, and what we hold now.
    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (!peer.rtc || !peer.handshake)
        continue;
      if (entry.height === this.chain.height)
        peer.sendInv([new InvItem(invTypes.BLOCK, hash)]);
      this.sendBlockRange(peer);
    }
  }

  /**
   * Fetch the newest blocks of our chain not held whole, newest first,
   * until the window is full: those a sync took filtered, or all of them
   * after a reload.
   * @returns {Promise}
   */

  async fillWindow() {
    if (!this.window || !this.chain.synced || this.windowFilling)
      return;

    this.windowFilling = true;

    try {
      const tip = this.chain.height;
      const queue = [];

      for (let i = 0; i < this.window.maxBlocks && tip - i >= 0; i++) {
        const height = tip - i;
        const hash = await this.chain.getHash(height);

        // Below where our chain starts.
        if (!hash)
          break;

        if (!this.window.has(hash))
          queue.push({hash, height});
      }

      this.windowQueue = queue;
    } finally {
      this.windowFilling = false;
    }

    this.pumpWindow();
  }

  /**
   * The peer to fetch the window from: a full node.
   * @private
   * @returns {Peer|null}
   */

  getWindowPeer() {
    const load = this.peers.load;

    if (load && load.handshake && !load.rtc
        && (load.services & services.NETWORK)) {
      return load;
    }

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (peer.handshake && !peer.rtc && (peer.services & services.NETWORK))
        return peer;
    }

    return null;
  }

  /**
   * Ask for the next of the window's blocks, as many at a time as a peer
   * is given in a sync.
   * @private
   */

  pumpWindow() {
    if (!this.window || this.windowQueue.length === 0)
      return;

    const peer = this.getWindowPeer();

    if (!peer)
      return;

    if (!peer.windowMap)
      peer.windowMap = new BufferMap();

    const items = [];

    while (this.windowQueue.length > 0
           && peer.windowMap.size + items.length < Pool.MAX_PEER_BLOCKS) {
      const {hash, height} = this.windowQueue.shift();

      if (this.window.has(hash))
        continue;

      if (this.window.isFullBelow(height)) {
        this.windowQueue = [];
        break;
      }

      peer.windowMap.set(hash, height);
      items.push(hash);
    }

    if (items.length > 0)
      peer.getItems(invTypes.BLOCK, items);
  }

  /**
   * Handle a block fetched for the window: kept if it is the block our
   * chain has at that height.
   * @private
   * @param {Peer} peer
   * @param {Block} block
   * @returns {Promise}
   */

  async handleWindowBlock(peer, block) {
    const hash = block.hash();
    const height = peer.windowMap.get(hash);

    peer.windowMap.delete(hash);

    if (!block.verify()) {
      this.logger.warning(
        'Peer sent an invalid block (%s).',
        peer.hostname());
      peer.increaseBan(100);
      return;
    }

    const entry = await this.chain.getEntry(hash);

    if (entry && entry.height === height
        && await this.chain.isMainChain(entry)) {
      if (this.relay)
        this.relay.removeBlock(block);
      const raw = block.toRaw();
      if (this.window.add(height, hash, raw)) {
        this.storeWindowBlock(height, hash, raw);
        this.emit('window', this.window);
      } else if (this.window.isFullBelow(height)) {
        this.windowQueue = [];
      }
    }

    if (peer.windowMap.size === 0) {
      // A round in: what we hold now, to our page peers.
      for (let p = this.peers.head(); p; p = p.next) {
        if (p.rtc && p.handshake)
          this.sendBlockRange(p);
      }
      this.pumpWindow();
    }
  }

  /**
   * Handle `unknown` packet.
   * @method
   * @private
   * @param {Peer} peer
   * @param {UnknownPacket} packet
   */

  async handleUnknown(peer, packet) {
    switch (packet.cmd) {
      case 'getwtaddr':
        this.handleGetWTAddr(peer);
        return;
      case 'wtaddr':
        this.handleWTAddr(peer, packet.data);
        return;
      case 'rtcconfig':
        this.handleRTCConfig(peer, packet.data);
        return;
      case 'rtcannounce':
        this.handleRTCAnnounce(peer, packet.data);
        return;
      case 'rtcaddr':
        this.handleRTCAddr(peer, packet.data);
        return;
      case 'getrtcaddr':
        this.handleGetRTCAddr(peer);
        return;
      case 'rtcsignal':
        this.handleRTCSignal(peer, packet.data);
        return;
      case 'blockrange':
        this.handleBlockRange(peer, packet.data);
        return;
    }

    if (this.avalanche && this.avalanche.isAvalancheMessage(packet.cmd)) {
      const job = this.avalanche.handlePacket(peer, packet);

      // A proof's coins can take minutes to check (an SPV node fetches
      // them), and the peer's next messages, its votes among them, would
      // wait behind it and time out.
      if (packet.cmd === 'avaproof') {
        job.catch(err => this.emit('error', err));
        return;
      }

      await job;
      return;
    }

    this.logger.warning(
      'Unknown packet: %s (%s).',
      packet.cmd, peer.hostname());
  }

  /**
   * Create an inbound peer from an existing socket.
   * @private
   * @param {net.Socket} socket
   */

  addInbound(socket) {
    if (!this.opened) {
      socket.destroy();
      return;
    }

    const peer = this.createInbound(socket);

    this.logger.info('Added inbound peer (%s).', peer.hostname());

    this.peers.add(peer);
  }

  /**
   * Allocate a host from the host list.
   * @returns {NetAddress}
   */

  getHost() {
    if (this.options.webTransport)
      return this.getWTHost();

    for (const addr of this.hosts.nodes) {
      if (this.peers.has(addr.hostname))
        continue;

      return addr;
    }

    // Then the hosts that last answered a handshake, on a restart.
    while (this.knownGood.length > 0) {
      const addr = this.knownGood.shift();

      if (this.peers.has(addr.hostname) || this.oldChain.has(addr.hostname))
        continue;

      if (this.hosts.isBanned(addr.host) || this.isDiscouraged(addr.host))
        continue;

      return addr;
    }

    // Dial what the DNS seeds just returned before anything else in the
    // table. The table also fills with addresses gossiped by the first
    // peers, often stale or unroutable, and picking among them at random
    // made a fresh start take anywhere from one second to forty.
    while (this.hosts.seedQueue.length > 0) {
      const addr = this.hosts.seedQueue.shift();

      if (this.peers.has(addr.hostname) || this.oldChain.has(addr.hostname))
        continue;

      if (this.hosts.isBanned(addr.host) || this.isDiscouraged(addr.host))
        continue;

      return addr;
    }

    const services = this.options.getRequiredServices();
    const now = this.network.now();
    // Without requireBloom: once peers without bloom filters hold their
    // share of the slots, look for peers serving them.
    const bloomFull = this.options.spv && !this.options.requireBloom
      && this.bloomlessOutbound() >= this.maxBloomless();

    for (let i = 0; i < 100; i++) {
      const entry = this.hosts.getHost();

      if (!entry)
        break;

      const addr = entry.addr;

      if (this.peers.has(addr.hostname) || this.oldChain.has(addr.hostname))
        continue;

      if (!addr.isValid())
        continue;

      if (!addr.hasServices(services))
        continue;

      if (i < 60 && bloomFull && !addr.hasServices(common.services.BLOOM))
        continue;

      if (!this.options.onion && addr.isOnion())
        continue;

      if (i < 30 && now - entry.lastAttempt < 600)
        continue;

      if (i < 50 && addr.port !== this.network.port)
        continue;

      if (i < 95 && this.hosts.isBanned(addr.host))
        continue;

      if (this.isDiscouraged(addr.host))
        continue;

      return entry.addr;
    }

    return null;
  }

  /**
   * Create an outbound non-loader peer. These primarily
   * exist for transaction relaying.
   * @private
   */

  addOutbound() {
    if (!this.opened)
      return;

    if (this.peers.outbound - this.peers.avalanche >= this.options.maxOutbound)
      return;

    // Hang back if we don't
    // have a loader peer yet.
    if (!this.peers.load)
      return;

    // A full node keeps a few of its peers among the nodes that pass
    // pages' records on, so records reach every such node, whichever other
    // nodes lie between them.
    let addr = null;
    if (!this.options.spv && !this.options.webTransport
        && this.pagesOutbound() < Pool.PAGES_OUTBOUND) {
      addr = this.getPagesHost();
    }

    if (!addr)
      addr = this.getHost();

    if (!addr)
      return;

    const peer = this.createOutbound(addr);

    this.peers.add(peer);

    this.emit('peer', peer);
  }

  /**
   * Attempt to refill the pool with peers (no lock).
   * @private
   */

  fillOutbound() {
    const outbound = this.peers.outbound - this.peers.avalanche;
    const need = this.options.maxOutbound - outbound;

    if (!this.peers.load)
      this.addLoader();

    if (this.avalanche) {
      // A few at a time, as Bitcoin ABC dials one each half second: many
      // listed avalanche nodes cannot be dialed, and filling every slot
      // at each refill redialed them several times a second.
      const more = Math.min(MAX_AVALANCHE_DIALS,
        this.avalancheOutboundLimit() - this.peers.avalanche);
      if (more > 0) {
        const now = Date.now();
        if (now - this.lastAvalancheDials >= this.avalancheDialInterval) {
          this.lastAvalancheDials = now;
          this.paceAvalancheDials();
          this.forgetTrimmed();
          for (let i = 0; i < more; i++)
            this.addAvalancheOutbound();
        } else {
          this.refill();
        }
      }
    }

    if (need <= 0)
      return;

    this.logger.debug('Refilling peers (%d/%d).',
      outbound,
      this.options.maxOutbound);

    for (let i = 0; i < need; i++)
      this.addOutbound();
  }

  /**
   * Create the avalanche processor, and the peer manager it registers
   * proofs with.
   * @private
   * @returns {Processor}
   */

  createAvalanche() {
    const opts = this.options;

    // Without coins, SPV finds each stake's transaction in its block.
    const Verifier = opts.spv ? SpvStakeVerifier : ChainStakeVerifier;
    const verifier = new Verifier({
      chain: this.chain,
      pool: this,
      dustThreshold: opts.avaproofStakeDustThreshold,
      confirmations: opts.avaproofStakeConfirmations
    });

    const peerData = opts.avalanchePeerData;

    const peerManager = new PeerManager({
      verifier,
      localProof: peerData ? peerData.proof : null,
      conflictingProofCooldown: opts.avalancheConflictingProofCooldown,
      stakingPreConsensus: opts.avalancheStakingPreConsensus,
      getTip: () => this.chain.tip
    });

    const processor = new Processor({
      peerManager,
      chain: this.chain,
      isIBD: () => !this.chain.synced,
      logger: opts.logger,
      minQuorumStake: opts.avaMinQuorumStake,
      minQuorumConnectedStakeRatio: opts.avaMinQuorumConnectedStakeRatio,
      minQuorumUnanimousStakeRatio: this.unanimousStakeRatio(),
      discourage: peer => this.discourage(peer),
      minAvaproofsNodeCount: opts.avaMinAvaproofsNodeCount,
      stakingRewards: opts.avalancheStakingRewards,
      stakingPreConsensus: opts.avalancheStakingPreConsensus,
      preConsensus: opts.avalanchePreConsensus,
      mempool: this.mempool,
      filterAwarePolling: opts.spv,
      answerPolls: !opts.spv,
      cooldown: opts.avaCooldown,
      peerData
    });

    processor.on('quorum', () => {
      this.logger.info('Avalanche quorum established.');
    });

    // As Bitcoin ABC acts on block votes: rejected or invalid blocks are
    // parked, accepted ones unparked, finalized ones unparked and final.
    processor.on('block vote', (entry, status) => {
      this.applyBlockVote(entry, status).catch((err) => {
        this.emit('error', err);
      });
    });

    processor.on('tx vote', (tx, status) => {
      this.applyTxVote(tx, status).catch((err) => {
        this.emit('error', err);
      });

      // For SPV clients: what avalanche decided of a transaction.
      const event = {
        [Processor.voteStatus.FINALIZED]: 'tx final',
        [Processor.voteStatus.REJECTED]: 'tx rejected',
        [Processor.voteStatus.INVALID]: 'tx invalid'
      }[status];
      if (event)
        this.emit(event, tx);

      // Our own, stalled: announced again, and polled again.
      if (status === Processor.voteStatus.STALE && !this.mempool
          && processor.watchedTxs.has(tx.txid())) {
        this.markStalled(tx.hash());
        this.broadcast(tx).catch(() => {});
        processor.watchTransaction(tx).catch((err) => {
          this.emit('error', err);
        });
        this.emit('tx stale', tx);
      }
    });

    // Bitcoin ABC polls each transaction entering the mempool.
    if (this.mempool) {
      this.mempool.on('tx', (tx) => {
        processor.transactionAddedToMempool(tx).catch((err) => {
          this.emit('error', err);
        });
      });
    }

    // As Bitcoin ABC logs them.
    const outcomes = ['invalidated', 'rejected', 'accepted', 'finalized',
      'stalled'];

    const items = ['proof', 'block', 'stake contender', 'tx'];

    processor.on('vote', (update) => {
      const what = items[update.type];
      const level = update.status === Processor.voteStatus.ACCEPTED
        || update.status === Processor.voteStatus.REJECTED
        ? 'debug'
        : 'info';
      this.logger[level]('Avalanche %s %s %s (height=%s).',
        outcomes[update.status], what, util.revHex(update.hash),
        update.type === Processor.itemTypes.BLOCK ? update.item.height : '-');
    });

    return processor;
  }

  /**
   * Set the wait before the next round of avalanche dials: back to the
   * least if the stake connected grew since the last round, or all the
   * stake known changed; else twice as long, up to the most.
   * @private
   */

  paceAvalancheDials() {
    const pm = this.avalanche.peerManager;
    const connected = pm.getConnectedPeersScore();
    const total = pm.getTotalPeersScore();

    // All the stake known, past its most yet: a proof that comes and
    // goes, as one no node of ours holds does, counts once.
    if (connected > this.avalancheDialScore
        || total > this.avalancheDialTotal) {
      this.avalancheDialInterval = AVALANCHE_DIAL_INTERVAL;
    } else {
      this.avalancheDialInterval = Math.min(this.avalancheDialInterval * 2,
        MAX_AVALANCHE_DIAL_INTERVAL);
    }

    this.avalancheDialScore = connected;
    this.avalancheDialTotal = Math.max(this.avalancheDialTotal, total);
  }

  /**
   * Short of the connected stake ratio, dial again the avalanche nodes
   * trimmed past the SPV few: the ratio held when they were closed, but
   * proofs learned since may have made the stake missing theirs.
   * @private
   */

  forgetTrimmed() {
    if (!this.options.spv || this.trimmed.size === 0)
      return;

    if (this.avalanche.hasConnectedRatio())
      return;

    this.logger.debug('Short of the connected stake ratio: dialing again'
      + ' %d trimmed avalanche nodes.', this.trimmed.size);

    this.trimmed.clear();
  }

  /**
   * The avalanche outbound connections to keep: an SPV node keeps a few,
   * once they hold the connected stake ratio.
   * @private
   * @returns {Number}
   */

  avalancheOutboundLimit() {
    const max = this.options.maxAvalancheOutbound;

    if (!this.options.spv || !this.avalanche)
      return max;

    // Short of the ratio, more nodes may hold the stake missing.
    if (!this.avalanche.hasConnectedRatio())
      return max;

    return Math.min(max, SPV_AVALANCHE_OUTBOUND);
  }

  /**
   * The share of stake with which a unanimous vote is final. An SPV node
   * does not listen, so may never have nodes for the connected ratio:
   * half by default. A full node keeps Bitcoin ABC's rule unless told.
   * @private
   * @returns {Number|null}
   */

  unanimousStakeRatio() {
    const ratio = this.options.avaMinQuorumUnanimousStakeRatio;

    if (ratio != null)
      return ratio;

    if (this.options.spv)
      return Processor.MIN_QUORUM_UNANIMOUS_STAKE_RATIO;

    return null;
  }

  /**
   * Act on a block vote.
   * @private
   * @param {ChainEntry} entry
   * @param {Number} status
   * @returns {Promise}
   */

  async applyBlockVote(entry, status) {
    const {voteStatus} = Processor;

    switch (status) {
      case voteStatus.REJECTED:
      case voteStatus.INVALID:
        await this.chain.park(entry);
        break;
      case voteStatus.ACCEPTED:
        await this.chain.unpark(entry);
        break;
      case voteStatus.FINALIZED:
        await this.chain.unpark(entry);
        await this.chain.finalize(entry);
        await this.finalizedBlockForMempool(entry);
        break;
    }
  }

  /**
   * Act on a transaction vote, as Bitcoin ABC: a rejected or invalid
   * transaction leaves the mempool with those spending it, a stalled one
   * too, to be fetched again; a finalized one is kept as final, with its
   * ancestors.
   * @private
   * @param {TX} tx
   * @param {Number} status
   * @returns {Promise}
   */

  async applyTxVote(tx, status) {
    const {voteStatus} = Processor;
    const mempool = this.mempool;
    const hash = tx.hash();

    if (!mempool)
      return;

    const conflicting = mempool.conflicting;
    const entry = mempool.getEntry(hash);

    switch (status) {
      case voteStatus.INVALID:
      case voteStatus.REJECTED: {
        if (entry) {
          mempool.evictEntry(entry);

          // The first it kept out goes back in; it waits aside.
          const others = conflicting.getConflicts(tx);
          for (const other of others)
            conflicting.remove(other.hash());
          if (others.length > 0)
            await this.tryMempool(others[0]);
          conflicting.add(tx);
        }

        if (status === voteStatus.INVALID) {
          conflicting.remove(hash);
          mempool.rejects.add(hash);
        }
        break;
      }

      // As Bitcoin ABC: it will not be mined, so it goes, and may come
      // back, then to be announced again even to peers that knew it.
      case voteStatus.STALE:
        if (entry)
          mempool.evictEntry(entry);
        conflicting.remove(hash);
        this.markStalled(hash);
        break;

      case voteStatus.ACCEPTED:
      case voteStatus.FINALIZED: {
        // Kept aside: it goes in, over those it conflicts with, and the
        // first of them waits aside.
        if (conflicting.has(hash)) {
          const displaced = mempool.getConflicts(tx);
          for (const other of displaced)
            mempool.evictEntry(other);
          conflicting.remove(hash);
          await this.tryMempool(tx);
          if (displaced.length > 0)
            conflicting.add(displaced[0].tx);
        }

        if (status !== voteStatus.FINALIZED)
          break;

        const final = mempool.getEntry(hash);
        if (!final)
          break;

        const finalized = await mempool.setAvalancheFinalized(final);
        for (const id of finalized || [])
          this.avalanche.setRecentlyFinalized(id);

        // Those conflicting with a final one never will be.
        for (const other of conflicting.getConflicts(tx)) {
          conflicting.remove(other.hash());
          mempool.rejects.add(other.hash());
        }
        break;
      }
    }
  }

  /**
   * Try a transaction in the mempool, as Bitcoin ABC's ProcessTransaction
   * when avalanche swaps transactions.
   * @private
   * @param {TX} tx
   * @returns {Promise} - Returns Boolean.
   */

  async tryMempool(tx) {
    try {
      await this.mempool.addTX(tx);
      return this.mempool.hasEntry(tx.hash());
    } catch (e) {
      if (e.type !== 'VerifyError')
        throw e;
      return false;
    }
  }

  /**
   * Avalanche finalized a block: the mempool keeps as final only the
   * transactions still in it or mined above it, and its transactions are
   * polled again, as Bitcoin ABC.
   * @private
   * @param {ChainEntry} entry
   * @returns {Promise}
   */

  async finalizedBlockForMempool(entry) {
    const mempool = this.mempool;

    if (!mempool || !this.avalanche.isPreconsensusActivated())
      return;

    // Transactions mined above the block, not final yet.
    const mined = new BufferSet();
    for (let e = this.chain.tip; e && e.height > entry.height;
      e = await this.chain.getPrevious(e)) {
      const block = await this.chain.getBlock(e.hash);
      // Without a block's data, keep them all.
      if (!block)
        return;
      for (const tx of block.txs)
        mined.add(tx.hash());
    }

    mempool.removeForFinalizedBlock(mined);

    for (const tx of mempool.getSnapshot().map(h => mempool.getTX(h)))
      await this.avalanche.transactionAddedToMempool(tx);
  }

  /**
   * Run the avalanche processor's periodic work: polls every 10ms, proof
   * invs and requests often, addresses and proofs every 2 to 5 minutes,
   * and dangling proofs every 5.
   * @private
   */

  startAvalancheTimers() {
    // stopTimer() replaces the list, which ends these.
    const timers = this.avalancheTimers;

    const repeat = (fn, delay) => {
      const index = timers.length;
      const run = async () => {
        try {
          await fn();
        } catch (e) {
          this.emit('error', e);
        }
        if (this.avalancheTimers === timers)
          timers[index] = setTimeout(run, delay());
      };
      timers.push(setTimeout(run, delay()));
    };

    repeat(() => {
      return this.avalanche.runEventLoop();
    }, () => Processor.TIME_STEP);

    repeat(() => {
      this.avalanche.flushProofInvs();
      this.avalanche.expireProofRequests();
      this.trimAvalancheOutbound();
    }, () => 5000);

    repeat(() => {
      this.avalanche.periodicNetworking();
    }, () => 2 * 60000 + Math.floor(Math.random() * 3 * 60000));

    repeat(() => {
      return this.avalanche.cleanupDanglingProofs();
    }, () => 5 * 60000);
  }

  /**
   * Open an outbound connection to an avalanche node. These have their
   * own slots, and need not serve blocks.
   * @private
   */

  addAvalancheOutbound() {
    if (!this.opened)
      return;

    if (this.peers.avalanche >= this.avalancheOutboundLimit())
      return;

    const addr = this.getAvalancheHost();

    if (!addr)
      return;

    const peer = this.createOutbound(addr);
    peer.requireNetwork = false;
    peer.avalancheOutbound = true;

    this.peers.add(peer);

    this.emit('peer', peer);
  }

  /**
   * Note an avalanche node a peer listed, if we can dial it: on the
   * default port.
   * @private
   * @param {NetAddress} addr
   * @param {Peer} peer
   */

  addAvalancheHost(addr, peer) {
    if (!this.avalanche || addr.port !== this.network.port)
      return;

    if (!addr.hasServices(common.services.AVALANCHE))
      return;

    let entry = this.avalancheHosts.get(addr.hostname);

    if (!entry) {
      entry = {addr, sources: new Set(), tried: 0};
      this.avalancheHosts.set(addr.hostname, entry);

      // Full: the least listed goes, so one peer's addrs cannot push out
      // what many peers listed.
      if (this.avalancheHosts.size > MAX_AVALANCHE_HOSTS) {
        let least = null;
        for (const [hostname, other] of this.avalancheHosts) {
          if (other !== entry
              && (!least || other.sources.size < least.sources.size)) {
            least = {hostname, sources: other.sources};
          }
        }
        this.avalancheHosts.delete(least.hostname);
      }
    }

    if (entry.sources.size < MAX_AVALANCHE_HOST_SOURCES)
      entry.sources.add(peer.id);
  }

  /**
   * The avalanche node most peers listed that we may dial now.
   * @private
   * @returns {NetAddress|null}
   */

  getListedAvalancheHost() {
    const now = this.network.now();
    let best = null;

    for (const entry of this.avalancheHosts.values()) {
      const {addr} = entry;

      if (now - entry.tried < AVALANCHE_HOST_RETRY)
        continue;

      if (this.peers.has(addr.hostname) || this.trimmed.has(addr.hostname))
        continue;

      if (this.hosts.isBanned(addr.host) || this.isDiscouraged(addr.host))
        continue;

      if (!this.options.onion && addr.isOnion())
        continue;

      if (!best || entry.sources.size > best.sources.size)
        best = entry;
    }

    if (!best)
      return null;

    best.tried = now;

    return best.addr;
  }

  /**
   * Pick a known host that says it speaks avalanche: first those most
   * peers listed, then any in the host list.
   * @private
   * @returns {NetAddress|null}
   */

  getAvalancheHost() {
    const listed = this.getListedAvalancheHost();

    if (listed)
      return listed;

    const now = this.network.now();

    for (let i = 0; i < 100; i++) {
      const entry = this.hosts.getHost();

      if (!entry)
        break;

      const addr = entry.addr;

      if (this.peers.has(addr.hostname))
        continue;

      if (!addr.isValid())
        continue;

      if (!addr.hasServices(common.services.AVALANCHE))
        continue;

      if (!this.options.onion && addr.isOnion())
        continue;

      if (i < 30 && now - entry.lastAttempt < 600)
        continue;

      if (this.hosts.isBanned(addr.host) || this.isDiscouraged(addr.host))
        continue;

      if (this.trimmed.has(addr.hostname))
        continue;

      return addr;
    }

    return null;
  }

  /**
   * Past an SPV node's few avalanche nodes, once they hold the connected
   * stake ratio, close the rest, and dial them no more: first connections
   * that are no node, then a staker's extra nodes, then the least staked
   * while the ratio still holds. Not a node with a poll out.
   * @private
   */

  trimAvalancheOutbound() {
    if (!this.options.spv || !this.avalanche)
      return;

    const limit = this.avalancheOutboundLimit();
    let excess = this.peers.avalanche - limit;

    if (excess <= 0)
      return;

    const ava = this.avalanche;
    const pm = ava.peerManager;
    const now = pm.ms();
    const candidates = [];

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (!peer.avalancheOutbound)
        continue;

      const node = pm.getNode(peer.id);

      if (node && node.nextRequestTime > now)
        continue;

      // Not a node yet, but maybe a staker's: its proof is being checked,
      // or it has not had the time to say hello.
      if (!node) {
        if (pm.pendingNodes.has(peer.id))
          continue;

        if (peer.time === 0 || Date.now() - peer.time < AVALANCHE_TRIM_GRACE)
          continue;
      }

      candidates.push({peer, staker: node ? pm.peers.get(node.peerId) : null});
    }

    const need = Math.round(pm.getTotalPeersScore()
      * Math.min(1, ava.minQuorumConnectedScoreRatio + AVALANCHE_TRIM_MARGIN));
    const left = new Map();
    let connected = pm.getConnectedPeersScore();

    // Stake lost closing it: a staker's last node's.
    const loss = ({staker}) => {
      if (!staker)
        return 0;
      const count = left.has(staker) ? left.get(staker) : staker.nodeCount;
      return count === 1 ? staker.proof.getScore() : 0;
    };

    while (excess > 0) {
      let best = null;
      let least = Infinity;

      for (const c of candidates) {
        if (c.closed)
          continue;
        const lost = loss(c);
        // What costs no stake goes even under the margin.
        if ((lost === 0 || connected - lost >= need) && lost < least) {
          best = c;
          least = lost;
        }
      }

      if (!best)
        break;

      best.closed = true;
      connected -= least;
      excess -= 1;

      if (best.staker) {
        const count = left.has(best.staker)
          ? left.get(best.staker)
          : best.staker.nodeCount;
        left.set(best.staker, count - 1);
      }

      this.logger.debug('Closing avalanche node past %d (%s).',
        limit, best.peer.hostname());

      this.trimmed.add(best.peer.hostname());

      if (this.trimmed.size > MAX_DISCOURAGED)
        this.trimmed.delete(this.trimmed.values().next().value);

      best.peer.destroy();
    }
  }

  /**
   * Attempt to refill the pool with peers (no lock).
   * @private
   */

  refill() {
    if (this.pendingRefill != null)
      return;

    this.pendingRefill = setTimeout(() => {
      this.pendingRefill = null;
      this.fillOutbound();
    }, 3000);
  }

  /**
   * Remove a peer from any list. Drop all load requests.
   * @private
   * @param {Peer} peer
   */

  removePeer(peer) {
    this.peers.remove(peer);

    for (const hash of peer.blockMap.keys())
      this.resolveBlock(peer, hash);

    for (const hash of peer.txMap.keys())
      this.resolveTX(peer, hash);

    for (const hash of peer.compactBlocks.keys()) {
      assert(this.compactBlocks.has(hash));
      this.compactBlocks.delete(hash);
    }

    peer.compactBlocks.clear();
  }

  /**
   * Ban peer.
   * @param {NetAddress} addr
   */

  ban(addr) {
    const peer = this.peers.get(addr.hostname);

    this.logger.debug('Banning peer (%s).', addr.hostname);

    this.hosts.ban(addr.host);
    this.hosts.remove(addr.hostname);

    if (peer)
      peer.destroy();
  }

  /**
   * Disconnect a peer and dial its host no more, as Bitcoin ABC
   * discourages a misbehaving peer: unlike a ban, its address is kept.
   * @param {Peer} peer
   */

  discourage(peer) {
    const host = peer.address.host;

    this.logger.debug('Discouraging peer (%s).', peer.hostname());

    this.discouraged.delete(host);
    this.discouraged.add(host);

    // Bitcoin ABC's rolling filter holds 50,000.
    if (this.discouraged.size > MAX_DISCOURAGED)
      this.discouraged.delete(this.discouraged.values().next().value);

    peer.destroy();
  }

  /**
   * Whether a host was discouraged.
   * @param {String} host
   * @returns {Boolean}
   */

  isDiscouraged(host) {
    return this.discouraged.has(host);
  }

  /**
   * Unban peer.
   * @param {NetAddress} addr
   */

  unban(addr) {
    this.hosts.unban(addr.host);
  }

  /**
   * Set the spv filter.
   * @param {BloomFilter} filter
   * @param {String?} enc
   */

  setFilter(filter) {
    if (!this.options.spv)
      return;

    this.spvFilter = filter;
    this.queueFilterLoad();
  }

  /**
   * Watch a an address hash (filterload, SPV-only).
   * @param {Buffer|Hash} data
   * @param {String?} enc
   */

  watch(data, enc) {
    if (!this.options.spv)
      return;

    this.spvFilter.add(data, enc);

    // Peers with the filter get the item alone: resending the whole
    // filter for each, as an avalanche observer watches every stake, cost
    // hundreds of MB on mainnet. The rest get it in the filter on open.
    if (typeof data === 'string')
      data = Buffer.from(data, enc);

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (peer.spvFilterLoaded)
        peer.send(new packets.FilterAddPacket(data));
    }
  }

  /**
   * Reset the spv filter (filterload, SPV-only).
   */

  unwatch() {
    if (!this.options.spv)
      return;

    this.spvFilter.reset();
    this.queueFilterLoad();
  }

  /**
   * Queue a resend of the bloom filter.
   */

  queueFilterLoad() {
    if (!this.options.spv)
      return;

    if (this.pendingFilter != null)
      return;

    this.pendingFilter = setTimeout(() => {
      this.pendingFilter = null;
      this.sendFilterLoad();
    }, 100);
  }

  /**
   * Resend the bloom filter to peers.
   */

  sendFilterLoad() {
    if (!this.options.spv)
      return;

    assert(this.spvFilter);

    const filter = this.getLoadFilter();

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if ((peer.services & services.BLOOM) || peer.rtc) {
        peer.sendFilterLoad(filter);
        if (peer.handshake)
          peer.spvFilterLoaded = true;
      }
    }
  }

  /**
   * The filter we load at peers: our own, or, synced and relaying, one
   * that matches every transaction.
   * @returns {BloomFilter}
   */

  getLoadFilter() {
    if (this.relay && this.chain.synced)
      return this.matchAll;
    return this.spvFilter;
  }

  /**
   * Add an address to the bloom filter (SPV-only).
   * @param {Address|AddressString} address
   */

  watchAddress(address) {
    if (typeof address === 'string')
      address = Address.fromString(address, this.network);

    const hash = Address.getHash(address);
    this.watch(hash);
  }

  /**
   * Add an outpoint to the bloom filter (SPV-only).
   * @param {Outpoint} outpoint
   */

  watchOutpoint(outpoint) {
    this.watch(outpoint.toRaw());
  }

  /**
   * Send `getblocks` to peer after building
   * locator and resolving orphan root.
   * @method
   * @param {Peer} peer
   * @param {Hash} orphan - Orphan hash to resolve.
   * @returns {Promise}
   */

  async resolveOrphan(peer, orphan) {
    const locator = await this.chain.getLocator();
    const root = this.chain.getOrphanRoot(orphan);

    assert(root);

    peer.sendGetBlocks(locator, root);
  }

  /**
   * Send `getheaders` to peer after building locator.
   * @method
   * @param {Peer} peer
   * @param {Hash} tip - Tip to build chain locator from.
   * @param {Hash?} stop
   * @returns {Promise}
   */

  async getHeaders(peer, tip, stop) {
    const locator = await this.chain.getLocator(tip);
    peer.sendGetHeaders(locator, stop);
  }

  /**
   * Send `getblocks` to peer after building locator.
   * @method
   * @param {Peer} peer
   * @param {Hash} tip - Tip hash to build chain locator from.
   * @param {Hash?} stop
   * @returns {Promise}
   */

  async getBlocks(peer, tip, stop) {
    const locator = await this.chain.getLocator(tip);
    peer.sendGetBlocks(locator, stop);
  }

  /**
   * Queue a `getdata` request to be sent.
   * @param {Peer} peer
   * @param {Hash[]} hashes
   */

  getBlock(peer, hashes) {
    if (!this.opened)
      return;

    if (!peer.handshake)
      throw new Error('Peer handshake not complete (getdata).');

    if (peer.destroyed)
      throw new Error('Peer is destroyed (getdata).');

    let now = Date.now();

    const items = [];

    for (const hash of hashes) {
      if (this.blockMap.has(hash))
        continue;

      this.blockMap.add(hash);
      peer.blockMap.set(hash, now);

      if (this.chain.synced)
        now += 100;

      items.push(hash);
    }

    if (items.length === 0)
      return;

    if (peer.blockMap.size >= common.MAX_BLOCK_REQUEST) {
      this.logger.warning(
        'Peer advertised too many blocks (%s).',
        peer.hostname());
      peer.destroy();
      return;
    }

    this.logger.debug(
      'Requesting %d/%d blocks from peer with getdata (%s).',
      items.length,
      this.blockMap.size,
      peer.hostname());

    if (!this.window) {
      peer.getBlock(items);
      return;
    }

    // A page fetches its window's blocks whole, the rest filtered: whole
    // within the newest of the best height known. A block's height is its
    // header's, or else its place after our tip: blocks come in order, and
    // these follow those already asked for.
    const best = this.getBestHeight();
    const before = this.blockMap.size - items.length;
    const filtered = [];
    const whole = [];

    for (let i = 0; i < items.length; i++) {
      const node = this.headerIndex.get(items[i]);
      const height = node ? node.height : this.chain.height + before + i + 1;

      if (height > best - this.window.maxBlocks)
        whole.push(items[i]);
      else
        filtered.push(items[i]);
    }

    peer.getBlock(filtered);
    peer.getItems(invTypes.BLOCK, whole);
  }

  /**
   * The best height we know of: our chain's, our header chain's, or what
   * the nodes we are connected to said in their versions.
   * @returns {Number}
   */

  getBestHeight() {
    let best = this.chain.height;

    if (this.headerTip)
      best = Math.max(best, this.headerTip.height);

    for (let peer = this.peers.head(); peer; peer = peer.next) {
      if (peer.handshake && !peer.rtc && (peer.services & services.NETWORK))
        best = Math.max(best, peer.height);
      else if (this.hasBlockRange(peer))
        best = Math.max(best, peer.blockRange.high);
    }

    return best;
  }

  /**
   * Queue a `getdata` request to be sent.
   * @param {Peer} peer
   * @param {Hash[]} hashes
   */

  getTX(peer, hashes) {
    if (!this.opened)
      return;

    if (!peer.handshake)
      throw new Error('Peer handshake not complete (getdata).');

    if (peer.destroyed)
      throw new Error('Peer is destroyed (getdata).');

    let now = Date.now();

    const items = [];

    for (const hash of hashes) {
      if (this.txMap.has(hash))
        continue;

      this.txMap.add(hash);
      peer.txMap.set(hash, now);

      now += 50;

      items.push(hash);
    }

    if (items.length === 0)
      return;

    if (peer.txMap.size >= common.MAX_TX_REQUEST) {
      this.logger.warning(
        'Peer advertised too many txs (%s).',
        peer.hostname());
      peer.destroy();
      return;
    }

    this.logger.debug(
      'Requesting %d/%d txs from peer with getdata (%s).',
      items.length,
      this.txMap.size,
      peer.hostname());

    peer.getTX(items);
  }

  /**
   * Test whether the chain has or has seen an item.
   * @method
   * @param {Hash} hash
   * @returns {Promise} - Returns Boolean.
   */

  async hasBlock(hash) {
    // Check the lock.
    if (this.locker.has(hash))
      return true;

    // Check the chain.
    if (await this.chain.has(hash))
      return true;

    return false;
  }

  /**
   * Test whether the mempool has or has seen an item.
   * @param {Hash} hash
   * @returns {Boolean}
   */

  hasTX(hash) {
    // Check the lock queue.
    if (this.locker.has(hash))
      return true;

    if (!this.mempool) {
      // Check the TX filter if
      // we don't have a mempool.
      if (!this.txFilter.added(hash))
        return true;
    } else {
      // Check the mempool.
      if (this.mempool.has(hash))
        return true;

      // If we recently rejected this item. Ignore.
      if (this.mempool.hasReject(hash)) {
        this.logger.spam('Saw known reject of %h.', hash);
        return true;
      }
    }

    return false;
  }

  /**
   * Queue a `getdata` request to be sent.
   * Check tx existence before requesting.
   * @param {Peer} peer
   * @param {Hash[]} hashes
   */

  ensureTX(peer, hashes) {
    const items = [];

    for (const hash of hashes) {
      if (this.hasTX(hash))
        continue;

      items.push(hash);
    }

    this.getTX(peer, items);
  }

  /**
   * Fulfill a requested tx.
   * @param {Peer} peer
   * @param {Hash} hash
   * @returns {Boolean}
   */

  resolveTX(peer, hash) {
    if (!peer.txMap.has(hash))
      return false;

    peer.txMap.delete(hash);

    assert(this.txMap.has(hash));
    this.txMap.delete(hash);

    return true;
  }

  /**
   * Fulfill a requested block.
   * @param {Peer} peer
   * @param {Hash} hash
   * @returns {Boolean}
   */

  resolveBlock(peer, hash) {
    if (!peer.blockMap.has(hash))
      return false;

    peer.blockMap.delete(hash);

    assert(this.blockMap.has(hash));
    this.blockMap.delete(hash);

    return true;
  }

  /**
   * Fulfill a requested item.
   * @param {Peer} peer
   * @param {InvItem} item
   * @returns {Boolean}
   */

  resolveItem(peer, item) {
    if (item.isBlock())
      return this.resolveBlock(peer, item.hash);

    if (item.isTX())
      return this.resolveTX(peer, item.hash);

    return false;
  }

  /**
   * Broadcast a transaction or block.
   * @param {TX|Block} msg
   * @returns {Promise}
   */

  broadcast(msg) {
    const hash = msg.hash();

    let item = this.invMap.get(hash);

    if (item) {
      item.refresh();
      item.announce();
    } else {
      item = new BroadcastItem(this, msg);
      item.start();
      item.announce();
    }

    return new Promise((resolve, reject) => {
      item.addJob(resolve, reject);
    });
  }

  /**
   * Announce a block to all peers.
   * @param {Block} tx
   */

  announceBlock(msg) {
    for (let peer = this.peers.head(); peer; peer = peer.next)
      peer.announceBlock(msg);
  }

  /**
   * Have every peer told of a transaction again, though it knew it: its
   * avalanche vote stalled.
   * @param {Hash} hash
   */

  markStalled(hash) {
    for (let peer = this.peers.head(); peer; peer = peer.next)
      peer.markStalled(hash);
  }

  /**
   * Announce a transaction to all peers.
   * @param {TX} tx
   */

  announceTX(msg) {
    for (let peer = this.peers.head(); peer; peer = peer.next)
      peer.announceTX(msg);
  }
}

/**
 * Discovery interval for UPNP and DNS seeds.
 * @const {Number}
 * @default
 */

Pool.DISCOVERY_INTERVAL = 120000;

/**
 * Outbound peers a full node keeps among nodes passing pages' records.
 * @const {Number}
 * @default
 */

Pool.PAGES_OUTBOUND = 2;

/**
 * Bytes of header chain blocks to keep in flight or waiting to connect.
 * @const {Number}
 * @default
 */

Pool.BLOCK_BUFFER_BYTES = 512 << 20;

/**
 * Most header chain blocks in flight or waiting to connect.
 * @const {Number}
 * @default
 */

Pool.MAX_HEADER_WINDOW = 1024;

/**
 * Bytes of header chain blocks one peer may have in flight.
 * @const {Number}
 * @default
 */

Pool.PEER_BLOCK_BYTES = 128 << 20;

/**
 * Most header chain blocks one peer may have in flight.
 * @const {Number}
 * @default
 */

Pool.MAX_PEER_BLOCKS = 128;

/**
 * Block size assumed before any header chain block has arrived: the
 * largest possible, so that no peer starts with more than it can deliver
 * before its requests time out.
 * @const {Number}
 * @default
 */

Pool.INITIAL_BLOCK_SIZE = consensus.MAX_FORK_BLOCK_SIZE;

/**
 * Recent header chain blocks whose sizes size the download.
 * @const {Number}
 * @default
 */

Pool.BLOCK_SIZE_SAMPLES = 64;

/**
 * Pool Options
 * @alias module:net.PoolOptions
 */

class PoolOptions {
  /**
   * Create pool options.
   * @constructor
   */

  constructor(options) {
    this.network = Network.primary;
    this.logger = null;
    this.chain = null;
    this.mempool = null;

    this.nonces = new NonceList();

    this.prefix = null;
    this.checkpoints = true;
    this.spv = false;
    // An SPV pool asks for NODE_BLOOM unless told not to: without it, it
    // takes whole blocks and every relayed transaction, filtering them
    // itself. Bitcoin ABC turned bloom filters off by default in 0.34.5.
    this.requireBloom = true;
    this.bip37 = false;
    this.listen = false;
    this.compact = true;
    this.noRelay = false;
    this.host = '0.0.0.0';
    this.port = this.network.port;
    this.publicHost = '0.0.0.0';
    this.publicPort = this.network.port;
    this.maxOutbound = 8;
    this.maxInbound = 8;
    this.createSocket = this._createSocket.bind(this);
    this.createServer = tcp.createServer;
    this.wtPort = 0;
    this.wtHost = null;
    this.stunPort = 0;
    this.stunHost = null;
    this.webRTC = null;
    this.rtcMaxPeers = 4;
    this.stunServers = null;
    this.windowBlocks = WINDOW_BLOCKS;
    this.windowBytes = 0;
    this.wtServer = null;
    this.wtMaxInbound = 64;
    this.wtSeedPort = 0;
    this.wtSeedCert = null;
    this.wtSeedKey = null;
    this.webTransport = null;
    this.wtSeeds = null;
    this.wtStore = null;
    this.resolve = this._resolve.bind(this);
    this.maxBlockSize = this._maxBlockSize.bind(this);
    this.proxy = null;
    this.onion = false;
    this.upnp = false;
    this.selfish = false;
    this.version = common.PROTOCOL_VERSION;
    this.agent = common.USER_AGENT;
    this.banScore = common.BAN_SCORE;
    this.banTime = common.BAN_TIME;
    this.feeRate = -1;
    this.seeds = this.network.seeds;
    this.nodes = [];
    this.invTimeout = 60000;
    this.blockMode = 0;
    this.services = common.LOCAL_SERVICES;
    this.requiredServices = common.REQUIRED_SERVICES;
    this.memory = true;
    this.discover = true;
    this.avalanche = false;
    // As Bitcoin ABC (DEFAULT_MAX_AVALANCHE_OUTBOUND_CONNECTIONS): enough
    // to reach the nodes holding most of the stake.
    this.maxAvalancheOutbound = 150;
    this.avaproofStakeDustThreshold = null;
    this.avaproofStakeConfirmations = null;
    this.avaMinQuorumStake = null;
    this.avaCooldown = null;
    this.avalanchePeerData = null;
    this.avaPeersFile = null;
    this.avaMinQuorumConnectedStakeRatio = null;
    this.avaMinQuorumUnanimousStakeRatio = null;
    this.avaMinAvaproofsNodeCount = null;
    this.avalancheConflictingProofCooldown = null;
    this.avalancheStakingRewards = false;
    this.avalancheStakingPreConsensus = false;
    this.avalanchePreConsensus = false;

    this.fromOptions(options);
  }

  /**
   * Inject properties from object.
   * @private
   * @param {Object} options
   * @returns {PoolOptions}
   */

  fromOptions(options) {
    assert(options, 'Pool requires options.');
    assert(options.chain && typeof options.chain === 'object',
      'Pool options require a blockchain.');

    this.chain = options.chain;
    this.network = options.chain.network;
    this.logger = options.chain.logger;

    this.port = this.network.port;
    this.seeds = this.network.seeds;
    this.port = this.network.port;
    this.publicPort = this.network.port;

    if (options.logger != null) {
      assert(typeof options.logger === 'object');
      this.logger = options.logger;
    }

    if (options.mempool != null) {
      assert(typeof options.mempool === 'object');
      this.mempool = options.mempool;
    }

    if (options.avaPeersFile != null) {
      assert(typeof options.avaPeersFile === 'string');
      this.avaPeersFile = options.avaPeersFile;
    }

    if (options.prefix != null) {
      assert(typeof options.prefix === 'string');
      this.prefix = options.prefix;
    }

    if (options.checkpoints != null) {
      assert(typeof options.checkpoints === 'boolean');
      assert(options.checkpoints === this.chain.options.checkpoints);
      this.checkpoints = options.checkpoints;
    } else {
      this.checkpoints = this.chain.options.checkpoints;
    }

    if (options.spv != null) {
      assert(typeof options.spv === 'boolean');
      assert(options.spv === this.chain.options.spv);
      this.spv = options.spv;
    } else {
      this.spv = this.chain.options.spv;
    }

    if (options.requireBloom != null) {
      assert(typeof options.requireBloom === 'boolean');
      this.requireBloom = options.requireBloom;
    }

    if (options.bip37 != null) {
      assert(typeof options.bip37 === 'boolean');
      this.bip37 = options.bip37;
    }

    // Ask peers for their mempools: the network's default, unless said.
    this.requestMempool = this.network.requestMempool;
    if (options.requestMempool != null) {
      assert(typeof options.requestMempool === 'boolean');
      this.requestMempool = options.requestMempool;
    }

    if (options.listen != null) {
      assert(typeof options.listen === 'boolean');
      this.listen = options.listen;
    }

    if (options.compact != null) {
      assert(typeof options.compact === 'boolean');
      this.compact = options.compact;
    }

    if (options.noRelay != null) {
      assert(typeof options.noRelay === 'boolean');
      this.noRelay = options.noRelay;
    }

    if (options.host != null) {
      assert(typeof options.host === 'string');
      const raw = IP.toBuffer(options.host);
      this.host = IP.toString(raw);
      if (IP.isRoutable(raw))
        this.publicHost = this.host;
    }

    if (options.port != null) {
      assert((options.port & 0xffff) === options.port);
      this.port = options.port;
      this.publicPort = options.port;
    }

    if (options.publicHost != null) {
      assert(typeof options.publicHost === 'string');
      this.publicHost = IP.normalize(options.publicHost);
    }

    if (options.publicPort != null) {
      assert((options.publicPort & 0xffff) === options.publicPort);
      this.publicPort = options.publicPort;
    }

    if (options.maxOutbound != null) {
      assert(typeof options.maxOutbound === 'number');
      assert(options.maxOutbound > 0);
      this.maxOutbound = options.maxOutbound;
    }

    if (options.maxInbound != null) {
      assert(typeof options.maxInbound === 'number');
      this.maxInbound = options.maxInbound;
    }

    if (options.createSocket) {
      assert(typeof options.createSocket === 'function');
      this.createSocket = options.createSocket;
    }

    if (options.createServer) {
      assert(typeof options.createServer === 'function');
      this.createServer = options.createServer;
    }

    if (options.wtPort != null) {
      assert((options.wtPort & 0xffff) === options.wtPort);
      this.wtPort = options.wtPort;
    }

    if (options.wtHost != null) {
      assert(typeof options.wtHost === 'string');
      this.wtHost = options.wtHost;
    }

    if (options.stunPort != null) {
      assert((options.stunPort & 0xffff) === options.stunPort);
      this.stunPort = options.stunPort;
    }

    if (options.stunHost != null) {
      assert(typeof options.stunHost === 'string');
      this.stunHost = options.stunHost;
    }

    // A page: the RTCPeerConnection class, to connect to other pages.
    if (options.webRTC != null) {
      assert(typeof options.webRTC === 'function');
      this.webRTC = options.webRTC;
    }

    if (options.rtcMaxPeers != null) {
      assert((options.rtcMaxPeers >>> 0) === options.rtcMaxPeers);
      this.rtcMaxPeers = options.rtcMaxPeers;
    }

    // A page's STUN servers to fall back on (host:port): the network's
    // unless given.
    if (options.stunServers != null) {
      assert(Array.isArray(options.stunServers));
      this.stunServers = options.stunServers;
    }

    // A page's window of whole blocks: on with WebRTC, as it serves pages.
    if (options.windowBlocks != null) {
      assert((options.windowBlocks >>> 0) === options.windowBlocks);
      assert(options.windowBlocks > 0);
      this.windowBlocks = options.windowBlocks;
    }

    if (options.windowBytes != null) {
      assert((options.windowBytes >>> 0) === options.windowBytes);
      this.windowBytes = options.windowBytes;
    } else if (this.webRTC) {
      this.windowBytes = WINDOW_BYTES;
    }

    // Pages over WebTransport: inbound slots of their own.
    if (options.wtMaxInbound != null) {
      assert(typeof options.wtMaxInbound === 'number');
      this.wtMaxInbound = options.wtMaxInbound;
    }

    // A seed's listener: the certificate and key files (PEM) for its
    // domain, as from Let's Encrypt, reloaded once they change.
    if (options.wtSeedPort != null) {
      assert((options.wtSeedPort & 0xffff) === options.wtSeedPort);
      this.wtSeedPort = options.wtSeedPort;
    }

    if (options.wtSeedCert != null) {
      assert(typeof options.wtSeedCert === 'string');
      this.wtSeedCert = options.wtSeedCert;
    }

    if (options.wtSeedKey != null) {
      assert(typeof options.wtSeedKey === 'string');
      this.wtSeedKey = options.wtSeedKey;
    }

    if (this.wtSeedPort) {
      assert(this.wtSeedCert && this.wtSeedKey,
        'A WebTransport seed needs wt-seed-cert and wt-seed-key.');
    }

    // A WebTransport listener in place of the default, for tests.
    if (options.wtServer != null) {
      assert(typeof options.wtServer === 'object');
      this.wtServer = options.wtServer;
    }

    // Peers over WebTransport alone, as in a page: the WebTransport
    // class, and seeds to start from, with no DNS.
    if (options.webTransport != null) {
      assert(typeof options.webTransport === 'function');
      this.webTransport = options.webTransport;
      this.seeds = [];
    }

    // Seeds: "host:port" by domain name, or {host, port, hashes}. By
    // default the network's own, as its DNS seeds.
    if (options.wtSeeds != null) {
      assert(Array.isArray(options.wtSeeds));
      this.wtSeeds = options.wtSeeds;
    }

    this.wtSeeds = (this.wtSeeds || this.network.wtSeeds).map(parseWTSeed);

    // Keeps the endpoints learned, for the next start: {load, save}, of
    // a Buffer (as a page's localStorage).
    if (options.wtStore != null) {
      assert(typeof options.wtStore.load === 'function');
      assert(typeof options.wtStore.save === 'function');
      this.wtStore = options.wtStore;
    }

    if (options.resolve) {
      assert(typeof options.resolve === 'function');
      this.resolve = options.resolve;
    }

    if (options.proxy) {
      assert(typeof options.proxy === 'string');
      this.proxy = options.proxy;
    }

    if (options.onion != null) {
      assert(typeof options.onion === 'boolean');
      this.onion = options.onion;
    }

    if (options.upnp != null) {
      assert(typeof options.upnp === 'boolean');
      this.upnp = options.upnp;
    }

    if (options.selfish) {
      assert(typeof options.selfish === 'boolean');
      this.selfish = options.selfish;
    }

    if (options.version) {
      assert(typeof options.version === 'number');
      this.version = options.version;
    }

    if (options.agent) {
      assert(typeof options.agent === 'string');
      assert(options.agent.length <= 255);
      this.agent = options.agent;
    }

    if (options.banScore != null) {
      assert(typeof this.options.banScore === 'number');
      this.banScore = this.options.banScore;
    }

    if (options.banTime != null) {
      assert(typeof this.options.banTime === 'number');
      this.banTime = this.options.banTime;
    }

    if (options.feeRate != null) {
      assert(typeof this.options.feeRate === 'number');
      this.feeRate = this.options.feeRate;
    }

    if (options.seeds) {
      assert(Array.isArray(options.seeds));
      this.seeds = options.seeds;
    }

    if (options.nodes) {
      assert(Array.isArray(options.nodes));
      this.nodes = options.nodes;
    }

    if (options.only != null) {
      assert(Array.isArray(options.only));
      if (options.only.length > 0) {
        this.nodes = options.only;
        this.maxOutbound = options.only.length;
        this.discover = false;
      }
    }

    if (options.discover != null) {
      assert(typeof options.discover === 'boolean');
      this.discover = options.discover;;
    }

    if (options.avalanche != null) {
      assert(typeof options.avalanche === 'boolean');
      this.avalanche = options.avalanche;
    }

    if (options.maxAvalancheOutbound != null) {
      assert((options.maxAvalancheOutbound >>> 0)
        === options.maxAvalancheOutbound);
      this.maxAvalancheOutbound = options.maxAvalancheOutbound;
    }

    if (options.avalanchePreConsensus != null) {
      assert(typeof options.avalanchePreConsensus === 'boolean');
      this.avalanchePreConsensus = options.avalanchePreConsensus;
    }

    if (options.avalancheStakingPreConsensus != null) {
      assert(typeof options.avalancheStakingPreConsensus === 'boolean');
      this.avalancheStakingPreConsensus = options.avalancheStakingPreConsensus;
    }

    if (options.avalancheStakingRewards != null) {
      assert(typeof options.avalancheStakingRewards === 'boolean');
      this.avalancheStakingRewards = options.avalancheStakingRewards;
    }

    for (const name of ['avaproofStakeDustThreshold',
      'avaproofStakeConfirmations',
      'avaMinQuorumStake',
      'avaCooldown',
      'avaMinQuorumConnectedStakeRatio',
      'avaMinQuorumUnanimousStakeRatio',
      'avaMinAvaproofsNodeCount',
      'avalancheConflictingProofCooldown']) {
      if (options[name] != null) {
        assert(typeof options[name] === 'number' && options[name] >= 0);
        this[name] = options[name];
      }
    }

    if (options.invTimeout != null) {
      assert(typeof options.invTimeout === 'number');
      this.invTimeout = options.invTimeout;
    }

    if (options.blockMode != null) {
      assert(typeof options.blockMode === 'number');
      this.blockMode = options.blockMode;
    }

    if (options.memory != null) {
      assert(typeof options.memory === 'boolean');
      this.memory = options.memory;
    }

    if (this.spv) {
      // Without bloom filters, peers relay every transaction unless told
      // not to (noRelay): a node offering none relays nothing to a peer
      // that asked for no relay, filter or not.
      if (this.requireBloom) {
        this.requiredServices |= common.services.BLOOM;
        this.noRelay = true;
      }
      this.services &= ~common.services.NETWORK;
      this.checkpoints = true;
      this.compact = false;
      this.bip37 = false;
      this.listen = false;
    }

    if (this.selfish) {
      this.services &= ~common.services.NETWORK;
      this.bip37 = false;
    }

    if (this.bip37)
      this.services |= common.services.BLOOM;

    // A full node passes pages' records on, and introduces pages.
    if (!this.spv)
      this.services |= common.services.PAGES;

    if (this.proxy)
      this.listen = false;

    // A staking node: as Bitcoin ABC, the only kind saying NODE_AVALANCHE.
    if (options.avalanchePeerData) {
      assert(!this.spv, 'An SPV node cannot stake.');
      this.avalanchePeerData = options.avalanchePeerData;
      this.services |= common.services.AVALANCHE;
    }

    if (options.services != null) {
      assert((options.services >>> 0) === options.services);
      this.services = options.services;
    }

    if (options.requiredServices != null) {
      assert((options.requiredServices >>> 0) === options.requiredServices);
      this.requiredServices = options.requiredServices;
    }

    return this;
  }

  /**
   * Instantiate options from object.
   * @param {Object} options
   * @returns {PoolOptions}
   */

  static fromOptions(options) {
    return new PoolOptions().fromOptions(options);
  }

  /**
   * Get the chain height.
   * @private
   * @returns {Number}
   */

  getHeight() {
    return this.chain.height;
  }

  /**
   * Test whether the chain is synced.
   * @private
   * @returns {Boolean}
   */

  isFull() {
    return this.chain.synced;
  }

  /**
   * Get required services for outbound peers.
   * @private
   * @returns {Number}
   */

  getRequiredServices() {
    return this.requiredServices;
  }

  /**
   * Create a version packet nonce.
   * @private
   * @param {String} hostname
   * @returns {Buffer}
   */

  createNonce(hostname) {
    return this.nonces.alloc(hostname);
  }

  /**
   * Test whether version nonce is ours.
   * @private
   * @param {Buffer} nonce
   * @returns {Boolean}
   */

  hasNonce(nonce) {
    return this.nonces.has(nonce);
  }

  /**
   * Get fee rate for txid.
   * @private
   * @param {Hash} hash
   * @returns {Rate}
   */

  getRate(hash) {
    if (!this.mempool)
      return -1;

    const entry = this.mempool.getEntry(hash);

    if (!entry)
      return -1;

    return entry.getRate();
  }

  /**
   * Get max block size
   * @private
   * @returns {Number}
   */

  _maxBlockSize() {
    // An SPV chain checks no deployments, so its state never has the
    // UAHF: go by the tip's height instead.
    if (this.spv) {
      return this.chain.height > this.network.block.uahfHeight
        ? consensus.MAX_FORK_BLOCK_SIZE
        : consensus.MAX_BLOCK_SIZE;
    }
    return this.chain.state.maxBlockSize();
  }

  /**
   * Default createSocket call.
   * @private
   * @param {Number} port
   * @param {String} host
   * @returns {net.Socket}
   */

  _createSocket(port, host) {
    if (this.proxy)
      return socks.connect(this.proxy, port, host);

    return tcp.createSocket(port, host);
  }

  /**
   * Default resolve call.
   * @private
   * @param {String} name
   * @returns {String[]}
   */

  _resolve(name) {
    if (this.onion)
      return socks.resolve(this.proxy, name);

    return dns.lookup(name);
  }
}

/**
 * Peer List
 * @alias module:net.PeerList
 */

class PeerList {
  /**
   * Create peer list.
   * @constructor
   * @param {Object} options
   */

  constructor() {
    this.map = new Map();
    this.ids = new Map();
    this.list = new List();
    this.load = null;
    this.inbound = 0;
    this.outbound = 0;
    this.avalanche = 0;
    this.rtc = 0;
  }

  /**
   * Get the list head.
   * @returns {Peer}
   */

  head() {
    return this.list.head;
  }

  /**
   * Get the list tail.
   * @returns {Peer}
   */

  tail() {
    return this.list.tail;
  }

  /**
   * Get list size.
   * @returns {Number}
   */

  size() {
    return this.list.size;
  }

  /**
   * Add peer to list.
   * @param {Peer} peer
   */

  add(peer) {
    assert(this.list.push(peer));

    assert(!this.map.has(peer.hostname()));
    this.map.set(peer.hostname(), peer);

    assert(!this.ids.has(peer.id));
    this.ids.set(peer.id, peer);

    // Pages over WebRTC count apart, taking no node's slot.
    if (peer.rtc) {
      this.rtc += 1;
      return;
    }

    if (peer.outbound)
      this.outbound += 1;

    if (peer.avalancheOutbound)
      this.avalanche += 1;
    else
      this.inbound += 1;
  }

  /**
   * Remove peer from list.
   * @param {Peer} peer
   */

  remove(peer) {
    assert(this.list.remove(peer));

    assert(this.ids.has(peer.id));
    this.ids.delete(peer.id);

    assert(this.map.has(peer.hostname()));
    this.map.delete(peer.hostname());

    if (peer === this.load) {
      assert(peer.loader);
      peer.loader = false;
      this.load = null;
    }

    if (peer.rtc) {
      this.rtc -= 1;
      return;
    }

    if (peer.outbound)
      this.outbound -= 1;

    if (peer.avalancheOutbound)
      this.avalanche -= 1;
    else
      this.inbound -= 1;
  }

  /**
   * Get peer by hostname.
   * @param {String} hostname
   * @returns {Peer}
   */

  get(hostname) {
    return this.map.get(hostname);
  }

  /**
   * Test whether a peer exists.
   * @param {String} hostname
   * @returns {Boolean}
   */

  has(hostname) {
    return this.map.has(hostname);
  }

  /**
   * Get peer by ID.
   * @param {Number} id
   * @returns {Peer}
   */

  find(id) {
    return this.ids.get(id);
  }

  /**
   * Destroy peer list (kills peers).
   */

  destroy() {
    let next;

    for (let peer = this.list.head; peer; peer = next) {
      next = peer.next;
      peer.destroy();
    }
  }
}

/**
 * Broadcast Item
 * Represents an item that is broadcasted via an inv/getdata cycle.
 * @alias module:net.BroadcastItem
 * @extends EventEmitter
 * @private
 * @emits BroadcastItem#ack
 * @emits BroadcastItem#reject
 * @emits BroadcastItem#timeout
 */

class BroadcastItem extends EventEmitter {
  /**
   * Create broadcast item.
   * @constructor
   * @param {Pool} pool
   * @param {TX|Block} msg
   */

  constructor(pool, msg) {
    super();

    assert(!msg.mutable, 'Cannot broadcast mutable item.');

    const item = msg.toInv();

    this.pool = pool;
    this.hash = item.hash;
    this.type = item.type;
    this.msg = msg;
    this.jobs = [];
  }

  /**
   * Add a job to be executed on ack, timeout, or reject.
   */

  addJob(resolve, reject) {
    this.jobs.push({ resolve, reject });
  }

  /**
   * Start the broadcast.
   */

  start() {
    assert(!this.timeout, 'Already started.');
    assert(!this.pool.invMap.has(this.hash), 'Already started.');

    this.pool.invMap.set(this.hash, this);

    this.refresh();

    return this;
  }

  /**
   * Refresh the timeout on the broadcast.
   */

  refresh() {
    if (this.timeout != null) {
      clearTimeout(this.timeout);
      this.timeout = null;
    }

    this.timeout = setTimeout(() => {
      this.emit('timeout');
      this.reject(new Error('Timed out.'));
    }, this.pool.options.invTimeout);
  }

  /**
   * Announce the item.
   */

  announce() {
    switch (this.type) {
      case invTypes.TX:
        this.pool.announceTX(this.msg);
        break;
      case invTypes.BLOCK:
        this.pool.announceBlock(this.msg);
        break;
      default:
        assert(false, 'Bad type.');
        break;
    }
  }

  /**
   * Finish the broadcast.
   */

  cleanup() {
    assert(this.timeout != null, 'Already finished.');
    assert(this.pool.invMap.has(this.hash), 'Already finished.');

    clearTimeout(this.timeout);
    this.timeout = null;

    this.pool.invMap.delete(this.hash);
  }

  /**
   * Finish the broadcast, return with an error.
   * @param {Error} err
   */

  reject(err) {
    this.cleanup();

    for (const job of this.jobs)
      job.reject(err);

    this.jobs.length = 0;
  }

  /**
   * Finish the broadcast successfully.
   */

  resolve() {
    this.cleanup();

    for (const job of this.jobs)
      job.resolve(false);

    this.jobs.length = 0;
  }

  /**
   * Handle an ack from a peer.
   * @param {Peer} peer
   */

  handleAck(peer) {
    setTimeout(() => {
      this.emit('ack', peer);

      for (const job of this.jobs)
        job.resolve(true);

      this.jobs.length = 0;
    }, 1000);
  }

  /**
   * Handle a reject from a peer.
   * @param {Peer} peer
   */

  handleReject(peer) {
    this.emit('reject', peer);

    for (const job of this.jobs)
      job.resolve(false);

    this.jobs.length = 0;
  }

  /**
   * Inspect the broadcast item.
   * @returns {String}
   */

  [inspectSymbol]() {
    const type = this.type === invTypes.TX ? 'tx' : 'block';
    const hash = util.revHex(this.hash);
    return `<BroadcastItem: type=${type} hash=${hash}>`;
  }
}

/**
 * Nonce List
 * @ignore
 */

class NonceList {
  /**
   * Create nonce list.
   * @constructor
   */

  constructor() {
    this.map = new BufferMap();
    this.hosts = new Map();
  }

  alloc(hostname) {
    for (;;) {
      const nonce = common.nonce();

      if (this.map.has(nonce))
        continue;

      this.map.set(nonce, hostname);

      assert(!this.hosts.has(hostname));
      this.hosts.set(hostname, nonce);

      return nonce;
    }
  }

  has(nonce) {
    return this.map.has(nonce);
  }

  remove(hostname) {
    const key = this.hosts.get(hostname);

    if (!key)
      return false;

    this.hosts.delete(hostname);

    assert(this.map.has(key));
    this.map.delete(key);

    return true;
  }
}

/**
 * Header Entry
 * @ignore
 */

class HeaderEntry {
  /**
   * Create header entry.
   * @constructor
   */

  constructor(hash, height) {
    this.hash = hash;
    this.height = height;
    this.prev = null;
    this.next = null;
  }
}

/*
 * Helpers
 */

function addSize(sizes, size) {
  sizes.push(size);
  if (sizes.length > Pool.BLOCK_SIZE_SAMPLES)
    sizes.shift();
}

/**
 * A WebTransport seed: "host:port", or {host, port, hashes: [hex]}.
 * @param {String|Object} seed
 * @returns {Object} {host, port, hashes}
 */

function parseWTSeed(seed) {
  if (typeof seed === 'string') {
    const {host, port} = IP.fromHostname(seed);
    assert(port !== 0, `WebTransport seed needs a port: ${seed}.`);
    return {host, port, hashes: []};
  }

  assert(seed && typeof seed.host === 'string');
  assert((seed.port & 0xffff) === seed.port && seed.port !== 0);

  const hashes = seed.hashes || [];
  assert(Array.isArray(hashes));

  for (const hash of hashes)
    assert(/^[0-9a-f]{64}$/.test(hash));

  return {host: seed.host, port: seed.port, hashes};
}

/**
 * An address for a seed known by domain name, which a NetAddress cannot
 * hold: the name for dialing and logs, and a placeholder IP from the
 * discard prefix (100::/64, RFC 6666) for the rest.
 * @param {String} host
 * @param {Number} port
 * @param {Number} index
 * @param {Number} services
 * @returns {NetAddress}
 */

function domainAddress(host, port, index, services) {
  const raw = Buffer.alloc(16, 0);
  raw[0] = 0x01;
  raw.writeUInt32BE(index + 1, 12);

  const addr = new NetAddress();
  addr.raw = raw;
  addr.host = host;
  addr.port = port;
  addr.hostname = IP.toHostname(host, port);
  addr.services = services;

  return addr;
}

/*
 * Expose
 */

module.exports = Pool;
