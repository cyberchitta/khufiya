import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as blacklist from './eth-stablecoin-blacklist.js';
import { makeRpc } from './evm-logs.js';
import * as privacyPools from './privacy-pools-flows.js';
import * as tornado from './tornado-flows.js';

const HEAD = 26_010_064; // the readers stop 64 blocks short: 26,010,000
const SCANNED = 26_000_000;
const realFetch = globalThis.fetch;
let seen;

beforeEach(() => {
  seen = { ranges: [], inFlight: 0, maxInFlight: 0 };
  globalThis.fetch = async (_url, { body }) => {
    const { method, params } = JSON.parse(body);
    seen.inFlight++;
    seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
    await Bun.sleep(2);
    seen.inFlight--;
    if (method === 'eth_blockNumber') return Response.json({ result: '0x' + HEAD.toString(16) });
    seen.ranges.push([parseInt(params[0].fromBlock, 16), parseInt(params[0].toBlock, 16)]);
    return Response.json({ result: [] });
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('makeRpc', () => {
  // Ten workers per endpoint, each sending three requests one after another.
  const worker = async (rpc) => {
    for (let i = 0; i < 3; i++) await rpc('eth_blockNumber', []);
  };
  const load = (urls) => Promise.all(urls.map(makeRpc).flatMap((rpc) => Array.from({ length: 10 }, () => worker(rpc))));

  test('holds Tenderly to three requests in flight across all its chains', async () => {
    await load(['https://gateway.tenderly.co/public/mainnet', 'https://gateway.tenderly.co/public/base']);
    expect(seen.maxInFlight).toBe(3);
  });

  test('does not limit a host with no known limit', async () => {
    await load(['https://rpc.example/a', 'https://rpc.example/b']);
    expect(seen.maxInFlight).toBe(20);
  });
});

describe('Ethereum readers', () => {
  const cache = { scannedThrough: SCANNED, events: [] };
  const readers = [
    ['tornado', 1, () => tornado.scanFlows(cache)],
    ['privacy pools', 2, () => privacyPools.scanFlows(cache)],
    ['blacklist', 1, () => blacklist.scanEvents(cache, HEAD - 64)],
  ];

  test.each(readers)('%s asks for every new block, at most 1,500 at a time', async (_name, passes, scan) => {
    const { scannedThrough } = await scan();
    expect(scannedThrough).toBe(26_010_000);
    expect(Math.max(...seen.ranges.map(([from, to]) => to - from + 1))).toBe(1_500);
    const starts = seen.ranges.map(([from]) => from).sort((a, b) => a - b);
    const expected = [26_000_001, 26_001_501, 26_003_001, 26_004_501, 26_006_001, 26_007_501, 26_009_001];
    expect(starts).toEqual(expected.flatMap((from) => Array(passes).fill(from)));
    expect(seen.ranges.filter(([, to]) => to === 26_010_000)).toHaveLength(passes);
  });
});
