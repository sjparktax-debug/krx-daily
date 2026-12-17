// Daily OHLCV (last ~300 trading days, KRX regular session) for all KOSPI/KOSDAQ items. Source: Daum Finance, fallback Naver.
import { mkdir, writeFile } from 'node:fs/promises';
import {
  finalRows,
  fetchRequestOpts,
  retryDelays,
  isMissingListingStatus,
  FETCH_REQUEST_TIMEOUT_MS,
  FETCH_NORMAL_TRIES,
  FETCH_WORKERS,
} from './fetch-guards.mjs';
import { SourceHealth } from './source-health.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const startMs = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kstNow = () => new Date(Date.now() + 9 * 3600 * 1000);

class HttpStatusError extends Error {
  constructor(status, url) {
    super(url + ' : HTTP ' + status);
    this.status = status;
  }
}

async function get(url, headers = {}, tries = FETCH_NORMAL_TRIES, timeoutMs = FETCH_REQUEST_TIMEOUT_MS) {
  const delays = retryDelays(tries);
  let last;
  for (let i = 0; i < tries; i++) {
    let missing = false;
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
      if (r.ok) return r;
      last = new HttpStatusError(r.status, url);
      missing = isMissingListingStatus(r.status);
    } catch (e) { last = e; }
    if (missing) throw last; // a 4xx for this code will not change on a retry
    if (i < delays.length) await sleep(delays[i]);
  }
  if (last instanceof HttpStatusError) throw last;
  throw new Error(url + ' : ' + last);
}

async function list(market, stockOnly) {
  const out = [];
  for (let p = 1; ; p++) {
    const j = await (await get('https://m.stock.naver.com/api/stocks/marketValue/' + market + '?page=' + p + '&pageSize=100', {}, 3, 10000)).json();
    const arr = j.stocks || [];
    for (const s of arr) if (!stockOnly || s.stockEndType === 'stock') out.push({ code: s.itemCode, name: s.stockName, market, type: s.stockEndType });
    if (!arr.length || p * 100 >= j.totalCount) break;
  }
  return out;
}

// Daum daily bars = KRX regular session (close is the official closing price). Newest first.
async function daumDays(code, n, opts = {}) {
  const url = 'https://finance.daum.net/api/quote/A' + code + '/days?perPage=' + n + '&page=1';
  const j = await (await get(url, { referer: 'https://finance.daum.net/quotes/A' + code }, opts.tries || FETCH_NORMAL_TRIES, opts.timeoutMs || FETCH_REQUEST_TIMEOUT_MS)).json();
  return j.data || [];
}
// Naver daily bars (fallback). Note: the close includes after-hours trading, so it can differ from the official close.
async function naverDays(code, n, opts = {}) {
  const t = await (await get('https://fchart.stock.naver.com/sise.nhn?symbol=' + code + '&timeframe=day&count=' + n + '&requestType=0', {}, opts.tries || FETCH_NORMAL_TRIES, opts.timeoutMs || FETCH_REQUEST_TIMEOUT_MS)).text();
  return [...t.matchAll(/item data="([0-9|.]+)"/g)].map((m) => m[1].split('|'));
}

const daumRow = (x) => [x.date.slice(0, 10).replace(/-/g, ''), x.openingPrice, x.highPrice, x.lowPrice, x.tradePrice, x.accTradeVolume, Math.round(x.accTradePrice || 0)];
const naverRow = (r) => [r[0], +r[1], +r[2], +r[3], +r[4], +r[5], Math.round(+r[4] * +r[5])];

// A source that keeps failing (throttling, outage) must not eat the run. The 2026-12-17
// evening update (21:30 KST schedule, started 22:34) hit a Daum outage: the old breaker only
// shortened the Daum attempt to one 5 s try but still called Daum for every listing, and with
// 6 workers each listing waited ~5 s for Daum + ~1.3 s for Naver. 1,518 of 4,334 listings took
// 1,804 s and the 30 min budget stopped the run before anything could be published. Now both
// sources use the same circuit breaker as open.mjs (source-health.mjs): once more than half of
// the last ~20 requests fail, the source is skipped outright (the listing goes to the other
// source immediately) and one short probe is let through every 30 s.
const daumHealth = new SourceHealth({ label: 'daum', log: console.log });
const naverHealth = new SourceHealth({ label: 'naver', log: console.log });

// update.yml caps the job at 40 minutes. Stop taking new listings well before that so the run
// ends with a message instead of a cancellation. A run that could not collect every listing
// publishes nothing, so the data branch keeps its previous snapshot.
const BUDGET_MS = (Number(process.env.FETCH_BUDGET_MIN) || 30) * 60 * 1000;
const WORKERS = Number(process.env.FETCH_WORKERS) || FETCH_WORKERS;

const today = kstNow().toISOString().slice(0, 10).replace(/-/g, '');
const stocks = [...(await list('KOSPI', false)), ...(await list('KOSDAQ', false))];
console.log('listed', stocks.length);
await mkdir('out/d', { recursive: true });

let ok = 0, done = 0, latest = '', nDaum = 0, nNaver = 0;
const failed = [];
let idx = 0;

// One listing: Daum while the breaker allows it, Naver when Daum fails or has no rows for the
// code. A source the breaker marked degraded ('skip') is not called at all.
async function collect(s) {
  let rows = null, src = 'daum';
  const dMode = daumHealth.acquire();
  if (dMode !== 'skip') {
    try {
      const d = await daumDays(s.code, 300, fetchRequestOpts(dMode));
      daumHealth.record(true, dMode);
      rows = d.map(daumRow).reverse();
    } catch (e) {
      // Daum answers 400 for codes it does not carry (all 362 ETNs): the source is up, so
      // leave its health alone and go straight to Naver.
      if (isMissingListingStatus(e.status)) daumHealth.abstain(dMode);
      else daumHealth.record(false, dMode);
    }
  }
  if (!rows || !rows.length) {
    const nMode = naverHealth.acquire();
    if (nMode !== 'skip') {
      try {
        const n = await naverDays(s.code, 300, fetchRequestOpts(nMode));
        naverHealth.record(true, nMode);
        rows = n.map(naverRow);
        src = 'naver';
      } catch (e) {
        if (isMissingListingStatus(e.status)) naverHealth.abstain(nMode);
        else naverHealth.record(false, nMode);
      }
    }
  }
  if (!rows || !rows.length) throw new Error('no rows from daum or naver');
  // Today's bar is not final until the session has closed, so a run before that ends at the
  // previous session; after the close (or for a stock listed today) it is kept.
  rows = finalRows(rows, { today, nowMs: startMs, src });
  if (!rows.length) throw new Error('empty');
  await writeFile('out/d/' + s.code + '.csv', 'date,open,high,low,close,volume,value\n' + rows.map((r) => r.join(',')).join('\n') + '\n');
  s.last = rows[rows.length - 1][0]; s.n = rows.length; s.src = src;
  if (s.last > latest) latest = s.last;
  if (src === 'daum') nDaum++; else nNaver++;
  ok++;
}

async function worker() {
  while (true) {
    if (Date.now() - startMs > BUDGET_MS) return; // out of time: leave the rest for the next run
    if (idx >= stocks.length) return;
    const s = stocks[idx++];
    try { await collect(s); } catch (e) { failed.push(s.code); }
    done++;
    if (done % 500 === 0) console.log('progress', done, 'ok', ok, 'failed', failed.length, 'elapsed_s', Math.round((Date.now() - startMs) / 1000), daumHealth.degraded ? 'daum-degraded' : '', naverHealth.degraded ? 'naver-degraded' : '');
  }
}
await Promise.all(Array.from({ length: WORKERS }, worker));

const elapsedS = Math.round((Date.now() - startMs) / 1000);
const skipped = stocks.length - idx; // never attempted: the budget ran out first
console.log('ok', ok, 'daum', nDaum, 'naver', nNaver, 'failed', failed.length, 'skipped', skipped, 'latest', latest, 'elapsed_s', elapsedS);
if (skipped > 0) {
  console.error('stopped after', elapsedS, 's of a', BUDGET_MS / 60000, 'min budget:', skipped, 'listings were not collected; nothing is published, the data branch keeps its previous snapshot');
  process.exit(1);
}
if (stocks.length < 2000 || ok < stocks.length * 0.9) { console.error('too many failures'); process.exit(1); }

const index = {
  updated_kst: kstNow().toISOString().slice(0, 16).replace('T', ' '),
  latest_date: latest,
  count: ok,
  elapsed_s: elapsedS,
  source: { daum: nDaum, naver_fallback: nNaver },
  failed,
  columns: 'date,open,high,low,close,volume,value',
  note: 'KRX regular session. close = official closing price, value = trading value in KRW. Rows with src naver use after-hours-inclusive close and value = close*volume. Today\'s bar is included once it is final (from 15:40 KST for daum, 18:10 KST for naver); a run before that ends at the previous session.',
  stocks: stocks.filter((s) => s.n).map((s) => ({ code: s.code, name: s.name, market: s.market, type: s.type, last: s.last, n: s.n, src: s.src })),
};
await writeFile('out/index.json', JSON.stringify(index));
await writeFile('out/names.csv', 'code,name,market,last\n' + index.stocks.map((s) => [s.code, s.name.replace(/,/g, ' '), s.market, s.last].join(',')).join('\n') + '\n');
