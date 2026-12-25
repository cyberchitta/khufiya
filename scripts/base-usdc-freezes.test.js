import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

// A stand-in for the public Base endpoint: refuses ranges over 10,000 blocks,
// and answers 429 to the request numbers in `refuse`.
const FINALIZED = 75_000_000;
const FREEZES = [74_900_001, 74_909_999, 74_910_000, 74_955_555, 75_000_000, 75_000_001];
const ADDRESS = '0x' + 'ab'.repeat(20);
const hex = (n) => '0x' + n.toString(16);
const hash = (block) => '0x' + block.toString(16).padStart(64, '0');
const log = (block) => ({
  blockNumber: hex(block),
  logIndex: '0x1',
  blockTimestamp: hex(1_798_000_000),
  transactionHash: hash(block),
  topics: ['0x', '0x' + ADDRESS.slice(2).padStart(64, '0')],
});

let seen;
const answer = (method, [arg]) => {
  if (method === 'eth_getBlockByNumber' && arg === 'finalized') {
    return { result: { number: hex(FINALIZED), timestamp: hex(1_798_199_860) } };
  }
  if (method !== 'eth_getLogs') return { error: { code: -32601, message: `unexpected ${method} ${arg}` } };
  const [from, to] = [parseInt(arg.fromBlock, 16), parseInt(arg.toBlock, 16)];
  seen.ranges.push([from, to]);
  if (to - from + 1 > 10_000) return { error: { code: -32602, message: 'Block range too large' } };
  return { result: FREEZES.filter((b) => b >= from && b <= to).map(log) };
};

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const { method, params } = await request.json();
    const number = seen.requests++;
    seen.inFlight++;
    seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
    await Bun.sleep(5);
    seen.inFlight--;
    if (seen.refuse.includes(number)) return Response.json({ error: { code: -32005 } }, { status: 429 });
    return Response.json({ jsonrpc: '2.0', id: 1, ...answer(method, params) });
  },
});
process.env.BASE_RPC_URL = server.url.href;
const { fetchBaseFreezes } = await import('./base-usdc-freezes.js');

const dir = await mkdtemp(join(tmpdir(), 'base-freezes-'));
const cacheFile = join(dir, 'cache.json');
const OLD = [74_899_000, 0, 1_797_000_000, hash(74_899_000), ADDRESS];

afterAll(async () => {
  server.stop(true);
  await rm(dir, { recursive: true });
});

beforeEach(async () => {
  seen = { ranges: [], requests: 0, inFlight: 0, maxInFlight: 0, refuse: [] };
  await writeFile(cacheFile, JSON.stringify({ scannedThrough: 74_900_000, events: [OLD] }));
});

describe('fetchBaseFreezes', () => {
  test('extends the cache to the finalized block, once per freeze, in order', async () => {
    const { block, blockTime, rows } = await fetchBaseFreezes(cacheFile);
    expect(block).toBe(75_000_000);
    expect(blockTime).toBe('2026-12-25T11:57:40.000Z');
    expect(rows.map((r) => r.block_number)).toEqual([
      74_899_000, 74_900_001, 74_909_999, 74_910_000, 74_955_555, 75_000_000,
    ]);
    const cache = JSON.parse(await readFile(cacheFile, 'utf8'));
    expect(cache.scannedThrough).toBe(75_000_000);
    expect(cache.events).toHaveLength(6);
  });

  test('stays inside the endpoint limits: 10,000-block ranges, two at a time', async () => {
    await fetchBaseFreezes(cacheFile);
    expect(seen.ranges).toHaveLength(10);
    expect(seen.maxInFlight).toBe(2);
  });

  test('retries a refused request instead of losing its range', async () => {
    seen.refuse = [3];
    const { rows } = await fetchBaseFreezes(cacheFile);
    expect(rows).toHaveLength(6);
    expect(seen.requests).toBe(12);
  });
});
