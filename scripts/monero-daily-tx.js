// Monero transactions per UTC day, counted from block headers on public nodes.
// `num_txes` leaves out each block's coinbase, as the held history does.

const NODES = ['https://xmr-node.cakewallet.com:18081/json_rpc', 'http://nodes.hashvault.pro:18081/json_rpc'];
const DAY = 86_400;
const BLOCK_SECONDS = 120;
// Nodes refuse a restricted caller more headers than this in one request.
const SPAN = 1000;
// Volunteers run these nodes: 1,000 headers take them ~10 s, so ask for few at once.
const READERS = 3;
// Block times are set by miners and can run out of order by up to about two hours.
const SKEW = 7_200;

const utcDay = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);
const midnight = (date) => Date.parse(date) / 1000;

async function call(node, method, params) {
  const res = await fetch(node, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`${node} ${method} returned ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`${node} ${method}: ${body.error.message}`);
  return body.result;
}

async function headers(node, from, to) {
  const params = { start_height: from, end_height: to };
  const { headers: found } = await call(node, 'get_block_headers_range', params);
  const whole = found.length === to - from + 1 && found.every((h, i) => h.height === from + i);
  if (!whole) throw new Error(`${node}: blocks ${from}-${to} came back incomplete`);
  return found.map(({ timestamp, num_txes }) => ({ timestamp, txs: num_txes }));
}

// The last block safely before `time`, found by stepping at the target block rate.
async function heightBefore(node, time, tip) {
  let height = tip.height;
  let stamp = tip.timestamp;
  for (let step = 0; step < 20; step++) {
    if (stamp < time && time - stamp < 2 * SKEW) return height;
    height -= Math.round((stamp - (time - SKEW)) / BLOCK_SECONDS);
    [{ timestamp: stamp }] = await headers(node, height, height);
  }
  throw new Error(`${node}: no block found just before ${utcDay(time)}`);
}

// `blocks` must run from before `from` to after `to`, both inclusive UTC dates.
export function countByDay(blocks, from, to) {
  const totals = Map.groupBy(blocks, (block) => utcDay(block.timestamp));
  const days = Array.from({ length: (midnight(to) - midnight(from)) / DAY + 1 }, (_, i) =>
    utcDay(midnight(from) + i * DAY)
  );
  return days.map((day) => {
    const mined = totals.get(day);
    if (!mined) throw new Error(`no Monero blocks for ${day}`);
    return [day, mined.reduce((sum, block) => sum + block.txs, 0)];
  });
}

async function readBlocks(node, start, end) {
  const starts = Array.from({ length: Math.ceil((end - start + 1) / SPAN) }, (_, i) => start + i * SPAN);
  const batches = Array.from({ length: Math.ceil(starts.length / READERS) }, (_, i) =>
    starts.slice(i * READERS, (i + 1) * READERS)
  );
  const blocks = [];
  for (const batch of batches) {
    const read = await Promise.all(batch.map((at) => headers(node, at, Math.min(at + SPAN - 1, end))));
    blocks.push(...read.flat());
  }
  return blocks;
}

async function readNode(node, from) {
  const { count } = await call(node, 'get_block_count', {});
  // A few blocks short of the tip, so a reorganisation cannot change the count.
  const height = count - 11;
  const [{ timestamp }] = await headers(node, height, height);
  const to = utcDay(timestamp - SKEW - DAY);
  if (to < from) return [];
  const start = await heightBefore(node, midnight(from), { height, timestamp });
  return countByDay(await readBlocks(node, start, height), from, to);
}

// Daily counts from `from` to the last finished UTC day. The second node is
// asked only if the first fails.
export async function fetchMoneroTxPerDay(from) {
  const [first, second] = NODES;
  return readNode(first, from).catch((error) => {
    console.warn(`Monero node failed, trying the next: ${error.message}`);
    return readNode(second, from);
  });
}
