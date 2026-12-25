import { fetchMoneroTxPerDay } from './monero-daily-tx.js';

// Extends the Monero, Zcash-price and Bitcoin daily histories: Monero transactions
// from public Monero nodes, the rest from Coin Metrics' keyless community API. Published days are kept as they are: only days after the
// last one held are added. Prices are Coin Metrics' daily close, which differs
// from the bitinfocharts daily figure held before it by up to a few percent a
// day, with no drift (median ratio 1.00 over 2026).

const API = 'https://community-api.coinmetrics.io/v4/timeseries/asset-metrics';

// Monero's fixed tail emission: 0.6 XMR per two-minute block. Coin Metrics'
// own market cap uses a supply about 2.6% lower than the history held here, so
// market cap is price times the supply that history implies, plus emission.
const XMR_PER_DAY = 432;

const HELD = 'bitinfocharts.com to 2026-09-15, then community-api.coinmetrics.io/v4';
export const MONERO_SOURCE =
  'tx: bitinfocharts.com to 2026-09-15, then public Monero nodes. Fee: bitinfocharts.com to 2026-09-15, then community-api.coinmetrics.io/v4 (FeeTotNtv x PriceUSD / TxCnt)';
export const MARKET_SOURCE = `${HELD} (PriceUSD, TxCnt; XMR market cap = price x supply)`;

const DAY_MS = 86_400_000;
const lastRow = (series) => series[series.length - 1];
const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);

export function parseRows(body, metrics) {
  return body.data.map((row) => {
    const values = metrics.map((metric) => Number(row[metric] ?? NaN));
    if (!values.every((v) => Number.isFinite(v) && v > 0)) {
      throw new Error(`Coin Metrics ${row.asset} ${row.time}: missing or invalid ${metrics.join('/')}`);
    }
    return [row.time.slice(0, 10), ...values];
  });
}

// `rows` must continue `series` day by day: a gap would draw as a real move.
export function appendDays(series, rows) {
  const [lastDate] = lastRow(series);
  const added = rows.filter(([date]) => date > lastDate);
  const joined = [lastRow(series), ...added];
  const gap = added.findIndex(([date], i) => daysBetween(joined[i][0], date) !== 1);
  if (gap !== -1) throw new Error(`history has a gap between ${joined[gap][0]} and ${added[gap][0]}`);
  return [...series, ...added];
}

// A node reports its own counts, so a wrong or lagging one is caught here.
export function assertAgree(nodeRows, rows) {
  const counts = new Map(nodeRows);
  const off = rows.find(([d, tx]) => counts.has(d) && Math.abs(counts.get(d) - tx) > tx * 0.01);
  if (off) throw new Error(`Monero ${off[0]}: node counts ${counts.get(off[0])} tx, Coin Metrics ${off[1]}`);
}

export function extendMonero({ txPerDay, avgFeeUsd }, rows, nodeRows) {
  assertAgree(nodeRows, rows);
  return {
    txPerDay: appendDays(txPerDay, nodeRows),
    avgFeeUsd: appendDays(avgFeeUsd, rows.map(([d, tx, fees, price]) => [d, (fees * price) / tx])),
  };
}

export function extendMarket({ monero, zcash, bitcoinTxPerDay }, { xmr, zec, btc }) {
  const [capDate, cap] = lastRow(monero.marketCapUsd);
  const priceThen = new Map(monero.priceUsd).get(capDate);
  if (!priceThen) throw new Error(`no XMR price for ${capDate}, so no supply to extend market cap from`);
  const supply = (date) => cap / priceThen + XMR_PER_DAY * daysBetween(capDate, date);
  const prices = xmr.map(([d, , , price]) => [d, price]);
  return {
    monero: {
      priceUsd: appendDays(monero.priceUsd, prices),
      marketCapUsd: appendDays(monero.marketCapUsd, prices.map(([d, p]) => [d, p * supply(d)])),
    },
    zcash: { priceUsd: appendDays(zcash.priceUsd, zec) },
    bitcoinTxPerDay: appendDays(bitcoinTxPerDay, btc),
  };
}

async function fetchRows(fetchJson, asset, metrics, start) {
  const url = `${API}?assets=${asset}&metrics=${metrics.join(',')}&frequency=1d&start_time=${start}&page_size=10000&paging_from=start`;
  const body = await fetchJson(url);
  if (body.next_page_url) throw new Error(`Coin Metrics ${asset}: more than one page since ${start}`);
  return parseRows(body, metrics);
}

export async function fetchHistories(fetchJson, moneroPrev, marketPrev) {
  const start = [
    moneroPrev.txPerDay,
    moneroPrev.avgFeeUsd,
    marketPrev.monero.priceUsd,
    marketPrev.monero.marketCapUsd,
    marketPrev.zcash.priceUsd,
    marketPrev.bitcoinTxPerDay,
  ]
    .map((series) => lastRow(series)[0])
    .reduce((a, b) => (a < b ? a : b));
  const [nodeTx, xmr, zec, btc] = await Promise.all([
    fetchMoneroTxPerDay(lastRow(moneroPrev.txPerDay)[0]),
    fetchRows(fetchJson, 'xmr', ['TxCnt', 'FeeTotNtv', 'PriceUSD'], start),
    fetchRows(fetchJson, 'zec', ['PriceUSD'], start),
    fetchRows(fetchJson, 'btc', ['TxCnt'], start),
  ]);
  return { monero: extendMonero(moneroPrev, xmr, nodeTx), market: extendMarket(marketPrev, { xmr, zec, btc }) };
}
