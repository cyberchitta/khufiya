import { promises as fs } from 'fs';

// Shared JSON-RPC + log scanning for the on-chain readers. Free public RPCs
// differ mainly in how wide an eth_getLogs block range they accept, so each
// reader picks a span its endpoint allows; a range the endpoint still rejects is
// split in half and retried.

export const hex = (n) => '0x' + n.toString(16);

// Tenderly's cap per eth_getLogs on Ethereum without a key (measured 2026-12-25).
export const ETHEREUM_LOG_SPAN = 1_500;

// Requests in flight per host, across every reader: a refresh runs them all at
// once, and Tenderly was refusing requests at 4 in flight on Ethereum beside a
// Base scan's 2 (measured 2026-12-25). A host not listed is not limited.
const IN_FLIGHT = { 'gateway.tenderly.co': 3 };

function limiter(limit) {
  let active = 0;
  const waiting = [];
  return async (task) => {
    if (active < limit) active++;
    else await new Promise((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next(); // hands over the slot, so `active` is unchanged
      else active--;
    }
  };
}

const limiters = new Map(Object.entries(IN_FLIGHT).map(([host, limit]) => [host, limiter(limit)]));

// contract: evm-logs.test.js "makeRpc"
export function makeRpc(url) {
  const limited = limiters.get(new URL(url).host) ?? ((task) => task());
  const rpc = async function rpc(method, params) {
    for (let attempt = 0; ; attempt++) {
      try {
        const body = await limited(async () => {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: AbortSignal.timeout(60000),
          });
          if (!res.ok) throw new Error(`${method} returned ${res.status}`);
          return res.json();
        });
        if (body.error) {
          throw Object.assign(new Error(`${method}: ${JSON.stringify(body.error).slice(0, 160)}`), { rpc: true });
        }
        return body.result;
      } catch (error) {
        // An RPC-level error (e.g. range too wide) is the caller's to handle; a
        // transport error or 429 is retried with backoff.
        // Long scans hit free-tier rate limits in bursts, so back off up to ~30s
        // with jitter rather than failing the scan.
        if (error.rpc || attempt >= 10) throw error;
        const delay = Math.min(1000 * 2 ** attempt, 30000) * (0.5 + Math.random());
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  };
  rpc.url = url;
  return rpc;
}

// Block timestamps for `blocks`, as a Map block -> unix seconds. Backfilling a
// long event history needs thousands of these, and no keyless endpoint tried
// would take them as JSON-RPC batches (Tenderly 429s, Cloudflare and Ankr do
// not support batching, llamarpc and drpc 5xx), so they go one at a time,
// `concurrency` in flight. A block that comes back without a timestamp fails
// the call: a missing one would silently misdate an event rather than show up.
export async function blockTimes(rpc, blocks, { concurrency = 5 } = {}) {
  const unique = [...new Set(blocks)];
  const times = new Map();
  let next = 0;
  const worker = async () => {
    while (next < unique.length) {
      const block = unique[next++];
      const { timestamp } = (await rpc('eth_getBlockByNumber', [hex(block), false])) ?? {};
      if (!timestamp) throw new Error(`no timestamp for block ${block}`);
      times.set(block, parseInt(timestamp, 16));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
  return times;
}

async function getLogs(rpc, filter, fromBlock, toBlock) {
  try {
    return await rpc('eth_getLogs', [{ ...filter, fromBlock: hex(fromBlock), toBlock: hex(toBlock) }]);
  } catch (error) {
    if (!error.rpc || toBlock - fromBlock < 100) throw error;
    const mid = Math.floor((fromBlock + toBlock) / 2);
    return [...(await getLogs(rpc, filter, fromBlock, mid)), ...(await getLogs(rpc, filter, mid + 1, toBlock))];
  }
}

// All logs matching `filter` in [fromBlock, toBlock], in chain order. Ranges of
// `span` blocks run `concurrency` at a time; any failure fails the whole scan, so
// a partial result is never mistaken for a complete one.
export async function scanLogs(rpc, filter, fromBlock, toBlock, { span, concurrency = 1 }) {
  const ranges = [];
  for (let from = fromBlock; from <= toBlock; from += span) ranges.push([from, Math.min(from + span - 1, toBlock)]);
  const results = new Array(ranges.length);
  let next = 0;
  const worker = async () => {
    while (next < ranges.length) {
      const i = next++;
      results[i] = await getLogs(rpc, filter, ...ranges[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ranges.length) }, worker));
  return results.flat().filter((log) => !log.removed);
}

// Event caches: {"scannedThrough": N, "events": [[...], ...]}, one event per
// line so a refresh's diff shows exactly the events it added.
export async function readCache(file, scanFrom) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return { scannedThrough: scanFrom - 1, events: [] };
  }
}

export async function writeCache(file, cache) {
  const lines = cache.events.map((e) => JSON.stringify(e)).join(',\n');
  await fs.writeFile(file, `{"scannedThrough":${cache.scannedThrough},"events":[\n${lines}\n]}\n`);
}
