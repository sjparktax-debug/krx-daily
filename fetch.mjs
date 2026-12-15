// Daily OHLCV (last ~300 trading days, KRX regular session) for all KOSPI/KOSDAQ items. Source: Daum Finance, fallback Naver.
import { mkdir, writeFile } from 'node:fs/promises';
import { finalRows } from './fetch-guards.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const REQUEST_TIMEOUT_MS = 15000; // per request, so one slow endpoint cannot use up the 40 min job timeout
const SLOW_TIMEOUT_MS = 5000; // while a source looks unhealthy, one short attempt instead of retries
const startMs = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kstNow = () => new Date(Date.now() + 9 * 3600 * 1000);

async function get(url, headers = {}, tries = 4, timeoutMs = REQUEST_TIMEOUT_MS) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
      if (r.ok) return r;
      last = new Error('HTTP ' + r.status);
    } catch (e) { last = e; }
    await sleep(600 * (i + 1));
  }
  throw new Error(url + ' : ' + last);
}

async function list(market, stockOnly) {
  const out = [];
  for (let p = 1; ; p++) {
    const j = await (await get('https://m.stock.naver.com/api/stocks/marketValue/' + market + '?page=' + p + '&pageSize=100')).json();
    const arr = j.stocks || [];
    for (const s of arr) if (!stockOnly || s.stockEndType === 'stock') out.push({ code: s.itemCode, name: s.stockName, market, type: s.stockEndType });
    if (!arr.length || p * 100 >= j.totalCount) break;
  }
  return out;
}

// Daum daily bars = KRX regular session (close is the official closing price). Newest first.
async function daumDays(code, n, opts = {}) {
  const url = 'https://finance.daum.net/api/quote/A' + code + '/days?perPage=' + n + '&page=1';
  const j = await (await get(url, { referer: 'https://finance.daum.net/quotes/A' + code }, opts.tries || 4, opts.timeoutMs || REQUEST_TIMEOUT_MS)).json();
  return j.data || [];
}
// Naver daily bars (fallback). Note: the close includes after-hours trading, so it can differ from the official close.
async function naverDays(code, n) {
  const t = await (await get('https://fchart.stock.naver.com/sise.nhn?symbol=' + code + '&timeframe=day&count=' + n + '&requestType=0')).text();
  return [...t.matchAll(/item data="([0-9|.]+)"/g)].map((m) => m[1].split('|'));
}

const daumRow = (x) => [x.date.slice(0, 10).replace(/-/g, ''), x.openingPrice, x.highPrice, x.lowPrice, x.tradePrice, x.accTradeVolume, Math.round(x.accTradePrice || 0)];
const naverRow = (r) => [r[0], +r[1], +r[2], +r[3], +r[4], +r[5], Math.round(+r[4] * +r[5])];

// A source that keeps failing (throttling, outage) must not eat the run: 4 tries x 15 s for
// each of ~4,300 listings is hours of waiting, and the 40 min job timeout then cancels the run
// with nothing published (2026-12-15: both morning runs). While Daum looks unhealthy it is
// asked once with a short timeout instead of being retried, and Naver answers for that listing.
const HEALTH_WINDOW = 40;
const HEALTH_BAD_SHARE = 0.6;
const daumHealth = { results: [], degraded: false };
function recordDaum(fine) {
  const w = daumHealth.results;
  w.push(fine);
  if (w.length > HEALTH_WINDOW) w.shift();
  const bad = w.filter((x) => !x).length;
  const degraded = w.length >= 20 && bad / w.length > HEALTH_BAD_SHARE;
  if (degraded !== daumHealth.degraded) {
    daumHealth.degraded = degraded;
    console.log('daum health:', bad, 'of', w.length, 'recent requests failed -', degraded ? 'single try, 5 s timeout' : 'normal retries');
  }
}

// update.yml caps the job at 40 minutes. Stop taking new listings well before that so the run
// ends with a message instead of a cancellation. A run that could not collect every listing
// publishes nothing, so the data branch keeps its previous snapshot.
const BUDGET_MS = (Number(process.env.FETCH_BUDGET_MIN) || 30) * 60 * 1000;

const today = kstNow().toISOString().slice(0, 10).replace(/-/g, '');
const stocks = [...(await list('KOSPI', false)), ...(await list('KOSDAQ', false))];
console.log('listed', stocks.length);
await mkdir('out/d', { recursive: true });

let ok = 0, done = 0, latest = '', nDaum = 0, nNaver = 0;
const failed = [];
let idx = 0;
async function worker() {
  while (true) {
    if (Date.now() - startMs > BUDGET_MS) return; // out of time: leave the rest for the next run
    if (idx >= stocks.length) return;
    const s = stocks[idx++];
    try {
      let rows = null, src = 'daum';
      try {
        const d = await daumDays(s.code, 300, daumHealth.degraded ? { tries: 1, timeoutMs: SLOW_TIMEOUT_MS } : {});
        recordDaum(true);
        rows = d.map(daumRow).reverse();
      } catch (e) {
        recordDaum(false);
      }
      if (!rows || !rows.length) {
        src = 'naver';
        rows = (await naverDays(s.code, 300)).map(naverRow);
      }
      // Today's bar is not final until the session has closed, so a run before that ends at the
      // previous session; after the close (or for a stock listed today) it is kept.
      rows = finalRows(rows, { today, nowMs: startMs, src });
      if (!rows.length) throw new Error('empty');
      await writeFile('out/d/' + s.code + '.csv', 'date,open,high,low,close,volume,value\n' + rows.map((r) => r.join(',')).join('\n') + '\n');
      s.last = rows[rows.length - 1][0]; s.n = rows.length; s.src = src;
      if (s.last > latest) latest = s.last;
      if (src === 'daum') nDaum++; else nNaver++;
      ok++;
    } catch (e) { failed.push(s.code); }
    done++;
    if (done % 500 === 0) console.log('progress', done, 'ok', ok, 'failed', failed.length, 'elapsed_s', Math.round((Date.now() - startMs) / 1000), daumHealth.degraded ? 'daum-degraded' : '');
  }
}
await Promise.all(Array.from({ length: 6 }, worker));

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
