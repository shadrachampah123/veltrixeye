#!/usr/bin/env node
// Synthetic, Twelve-Data-shaped HTTP stub for local end-to-end QA only.
//
// Purpose: let the REAL API process (real provider adapter, real HTTP client,
// real ingestion pipeline) run a user journey without any network access or
// provider credential. It answers exactly the two vendor endpoints the adapter
// uses — `GET /time_series` and `GET /symbol_search` — with deterministic
// bars derived from the symbol and timestamp (same request ⇒ same data), so
// runs are reproducible. It never contacts the network and must never be used
// outside local QA: point `TWELVE_DATA_BASE_URL` at it, give the API any
// non-empty `TWELVE_DATA_API_KEY`, and nothing else changes.
//
//   node scripts/qa/synthetic-market-data-stub.mjs            # listens on 4101
//   PORT=4200 node scripts/qa/synthetic-market-data-stub.mjs  # custom port
//
// Unknown paths answer the vendor's error envelope with HTTP 404 so the adapter
// maps them the same way it would map a real vendor 404.

import http from 'node:http';

const PORT = Number.parseInt(process.env.PORT ?? '4101', 10);

/** Vendor intervals the adapter may request, in epoch-ms. */
const INTERVAL_MS = {
  '1min': 60_000,
  '5min': 300_000,
  '15min': 900_000,
  '30min': 1_800_000,
  '45min': 2_700_000,
  '1h': 3_600_000,
  '2h': 7_200_000,
  '4h': 14_400_000,
  '8h': 28_800_000,
  '1day': 86_400_000,
  '1week': 604_800_000,
  '1month': 2_592_000_000,
};

/** Matches the adapter's own page size; a full page makes it keep paging. */
const PAGE_SIZE = 5000;

const pad = (n) => String(n).padStart(2, '0');

/** Vendor wall-clock format: "YYYY-MM-DD HH:mm:ss" in the exchange zone (UTC here). */
function vendorDateTime(ms) {
  const d = new Date(ms);
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

/** Parse the adapter's start_date/end_date ("YYYY-MM-DD HH:mm:ss", UTC). */
function parseVendorDate(value, fallback) {
  if (typeof value !== 'string' || value === '') return fallback;
  const ms = Date.parse(value.replace(' ', 'T') + (value.endsWith('Z') ? '' : 'Z'));
  return Number.isFinite(ms) ? ms : fallback;
}

/** Small stable string hash → 0..2^31 (seed for the deterministic walk). */
function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic OHLCV bar for `symbol` at `time` — no randomness, no state. */
/**
 * Bar index (time / interval) every `SWEEP_EVERY` bars gets a deterministic
 * liquidity-sweep shape: its low sits far below the base (so it is always the
 * lowest low of any lookback window that contains it) while the close stays
 * inside the normal range with a long lower wick. Sparse on purpose: a
 * 100-bar lookback window never contains two of them, so the sweep bar is
 * always "the" anchor. The e2e journey pins `asOf` just after such a bar to
 * make detection form a setup deterministically.
 */
const SWEEP_EVERY = 1000;

function barFor(symbol, time, stepMs) {
  const seed = hashString(symbol);
  const step = time / 3_600_000; // hourly stepping index; slower waves on higher TFs
  const base = 80 + (seed % 900);
  const trend = Math.sin(step / 640 + (seed % 11)) * 6;
  const swing = Math.sin(step / 37 + (seed % 5)) * 2.2;
  const noise = Math.sin(step / 5 + (seed % 3)) * 0.9;
  const open = base + trend + swing + noise;
  const close = open + Math.sin(step / 2.3) * 1.1;
  let high = Math.max(open, close) + 0.35 + Math.abs(Math.cos(step / 3.1)) * 0.8;
  let low = Math.min(open, close) - 0.35 - Math.abs(Math.sin(step / 2.7)) * 0.8;
  if (stepMs !== undefined && (time / stepMs) % SWEEP_EVERY === 0) {
    low = base - 20;
    high = Math.max(open, close) + 0.3;
  }
  const volume = 1_000 + Math.floor(Math.abs(Math.sin(step / 9)) * 9_000);
  const f = (n) => n.toFixed(4);
  return {
    datetime: vendorDateTime(time),
    open: f(open),
    high: f(high),
    low: f(low),
    close: f(close),
    volume: String(volume),
  };
}

function timeSeries(url) {
  const symbol = url.searchParams.get('symbol') ?? '';
  const interval = url.searchParams.get('interval') ?? '1day';
  const stepMs = INTERVAL_MS[interval];
  if (stepMs === undefined) {
    return {
      status: 400,
      body: { status: 'error', code: 400, message: `unsupported interval "${interval}"` },
    };
  }
  const now = Date.now();
  const start = parseVendorDate(url.searchParams.get('start_date'), now - 30 * stepMs);
  const end = parseVendorDate(url.searchParams.get('end_date'), now);
  // Align to interval boundaries so every chunk of one range shares bar times.
  let cursor = Math.ceil(start / stepMs) * stepMs;
  const values = [];
  while (cursor <= end && values.length < PAGE_SIZE) {
    values.push(barFor(symbol, cursor, stepMs));
    cursor += stepMs;
  }
  return {
    status: 200,
    body: {
      meta: {
        symbol,
        interval,
        exchange: 'SYNTHETIC',
        exchange_timezone: 'UTC',
        type: 'Synthetic QA stub — not market data',
      },
      values,
      status: 'ok',
    },
  };
}

function symbolSearch(url) {
  const query = (url.searchParams.get('symbol') ?? '').trim().toUpperCase();
  const limit = Number.parseInt(url.searchParams.get('outputsize') ?? '30', 10);
  const universe = [
    { symbol: 'EUR/USD', instrument_name: 'Euro / US Dollar', instrument_type: 'Forex', exchange: 'SYNTHETIC', assetClass: 'forex', canonical: 'EURUSD' },
    { symbol: 'GBP/USD', instrument_name: 'British Pound / US Dollar', instrument_type: 'Forex', exchange: 'SYNTHETIC', assetClass: 'forex', canonical: 'GBPUSD' },
    { symbol: 'XAU/USD', instrument_name: 'Gold / US Dollar', instrument_type: 'Commodity', exchange: 'SYNTHETIC', assetClass: 'commodity', canonical: 'XAUUSD' },
    { symbol: 'BTC/USD', instrument_name: 'Bitcoin / US Dollar', instrument_type: 'Digital Currency', exchange: 'SYNTHETIC', assetClass: 'crypto', canonical: 'BTCUSD' },
    { symbol: 'SPY', instrument_name: 'SPDR S&P 500 ETF Trust', instrument_type: 'ETF', exchange: 'SYNTHETIC', assetClass: 'etf', canonical: 'SPY' },
  ];
  const matches = universe
    .filter((row) => query === '' || row.symbol.includes(query) || row.canonical.includes(query))
    .slice(0, Number.isFinite(limit) && limit > 0 ? limit : 30)
    .map(({ assetClass: _assetClass, canonical: _canonical, ...row }) => row);
  return { status: 200, body: { data: matches, status: 'ok' } };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  let result;
  if (req.method === 'GET' && url.pathname === '/time_series') result = timeSeries(url);
  else if (req.method === 'GET' && url.pathname === '/symbol_search') result = symbolSearch(url);
  else result = { status: 404, body: { status: 'error', code: 404, message: `no such endpoint: ${url.pathname}` } };
  const payload = JSON.stringify(result.body);
  res.writeHead(result.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
});

server.listen(PORT, '127.0.0.1', () => {
  console.info(`[synthetic-market-data] listening on http://127.0.0.1:${PORT} (time_series, symbol_search)`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
