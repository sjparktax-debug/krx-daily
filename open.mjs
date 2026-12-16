// Snapshot of today's opening prices (taken about 09:01:30 KST) for all KOSPI/KOSDAQ stocks. Source: Daum Finance, fallback Naver.
import { mkdir, writeFile } from 'node:fs/promises';
import { TARGET_KST, planWait, alreadyPublished, judgeSnapshot } from './guards.mjs';
import { SourceHealth } from './source-health.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
// The snapshot is time-critical (taken ~09:01:30 KST). A 2-day quote call answers in well under
// a second when the source is up, so wait at most this long; a slow source is skipped by the
// circuit breaker below instead of costing 4 x 15 s per listing (2026-12-16: 2 h 10 min run).
const REQUEST_TIMEOUT_MS = 5000; // per request while the source is healthy
const PROBE_TIMEOUT_MS = 3000; // the single probe while a source looks down
const NORMAL_TRIES = 2;
const PROBE_TRIES = 1;
const RETRY_BACKOFF_MS = 250;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kstNow = () => new Date(Date.now() + 9 * 3600 * 1000);

async function get(url, headers = {}, tries = NORMAL_TRIES, timeoutMs = REQUEST_TIMEOUT_MS) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
      if (r.ok) return r;
      last = new Error('HTTP ' + r.status);
    } catch (e) { last = e; }
    if (i < tries - 1) await sleep(RETRY_BACKOFF_MS * (i + 1));
  }
  throw new Error(url + ' : ' + last);
}

function requestOpts(mode) {
  return mode === 'probe'
    ? { tries: PROBE_TRIES, timeoutMs: PROBE_TIMEOUT_MS }
    : { tries: NORMAL_TRIES, timeoutMs: REQUEST_TIMEOUT_MS };
}

async function list(market, stockOnly) {
  const out = [];
  for (let p = 1; ; p++) {
    const j = await (await get('https://m.stock.naver.com/api/stocks/marketValue/' + market + '?page=' + p + '&pageSize=100', {}, 3, 8000)).json();
    const arr = j.stocks || [];
    for (const s of arr) if (!stockOnly || s.stockEndType === 'stock') out.push({ code: s.itemCode, name: s.stockName, market, type: s.stockEndType });
    if (!arr.length || p * 100 >= j.totalCount) break;
  }
  return out;
}

// Daum daily bars = KRX regular session (close is the official closing price). Newest first.
async function daumDays(code, n, opts = {}) {
  const j = await (await get('https://finance.daum.net/api/quote/A' + code + '/days?perPage=' + n + '&page=1', { referer: 'https://finance.daum.net/quotes/A' + code }, opts.tries || NORMAL_TRIES, opts.timeoutMs || REQUEST_TIMEOUT_MS)).json();
  return j.data || [];
}
// Naver daily bars (fallback). Note: the close includes after-hours trading, so it can differ from the official close.
async function naverDays(code, n, opts = {}) {
  const t = await (await get('https://fchart.stock.naver.com/sise.nhn?symbol=' + code + '&timeframe=day&count=' + n + '&requestType=0', {}, opts.tries || NORMAL_TRIES, opts.timeoutMs || REQUEST_TIMEOUT_MS)).text();
  return [...t.matchAll(/item data="([0-9|.]+)"/g)].map((m) => m[1].split('|'));
}

// The snapshot currently on the open branch, if it can be read (the branch is public, so no token
// is needed). Cache busted, otherwise a run right after a publish could see a stale copy.
async function publishedSnapshot() {
  const repo = process.env.GITHUB_REPOSITORY || 'sjparktax-debug/krx-daily';
  try {
    const r = await get('https://raw.githubusercontent.com/' + repo + '/open/open.json?t=' + Date.now(), {}, 2);
    return await r.json();
  } catch (e) {
    console.log('could not read the published snapshot:', String(e));
    return null;
  }
}

const stocks = [...(await list('KOSPI', true)), ...(await list('KOSDAQ', true))];
console.log('listed', stocks.length);

// Wait until 09:01:30 KST. The job is scheduled well before that because GitHub delays scheduled
// runs (2026-12-07..11 started 39-65 minutes late), so the wait absorbs the delay instead of
// moving the snapshot time.
// A run that starts much earlier than that gives up rather than snapshot a closed market.
{
  const n = kstNow();
  const target = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), TARGET_KST.hour, TARGET_KST.minute, TARGET_KST.second);
  const plan = planWait(n.getTime(), target);
  if (plan.action === 'skip') {
    console.log('started', Math.round(plan.waitMs / 60000), 'minutes before 09:01:30 KST; skipping this run');
    process.exit(0);
  }
  if (plan.action === 'wait') { console.log('waiting ms', plan.waitMs); await sleep(plan.waitMs); }
}

const today = kstNow().toISOString().slice(0, 10).replace(/-/g, '');

// A backup or a duplicate manual dispatch that lands after today's snapshot was published has
// nothing to add, and must not snapshot a later, noisier moment over it.
const existing = await publishedSnapshot();
if (alreadyPublished(existing, today, stocks.length)) {
  console.log('a snapshot for', today, 'is already published (count', existing.count, 'fetched', existing.fetched_kst + '); nothing to do');
  process.exit(0);
}

// Circuit breakers: when a source fails for most recent listings (Daum did for every listing on
// 2026-12-16), skip it and use the other source right away, probing once per cooldown.
const daumHealth = new SourceHealth({ label: 'daum', log: console.log });
const naverHealth = new SourceHealth({ label: 'naver', log: console.log });

// Hard cap on collection time after the wait, so a stalled source cannot run for hours. When it
// runs out, the partial result still goes through judgeSnapshot (which refuses a thin snapshot).
const COLLECT_BUDGET_MS = (Number(process.env.OPEN_BUDGET_MIN) || 10) * 60 * 1000;
const collectStart = Date.now();
const deadline = collectStart + COLLECT_BUDGET_MS;

const result = {};
let idx = 0, done = 0, ok = 0, traded = 0, nDaum = 0, nNaver = 0;
async function worker() {
  while (idx < stocks.length) {
    if (Date.now() >= deadline) return; // out of time: do not start more listings
    const s = stocks[idx++];
    try {
      let rec = null, has = false, daumDown = false;
      const dMode = daumHealth.acquire();
      if (dMode === 'skip') {
        daumDown = true;
      } else {
        try {
          const d = await daumDays(s.code, 2, requestOpts(dMode));
          daumHealth.record(true, dMode);
          has = d.length > 0;
          const t = d[0];
          if (t && t.date.slice(0, 10).replace(/-/g, '') === today && t.openingPrice > 0) {
            rec = { name: s.name, prev: t.prevClosingPrice, open: t.openingPrice, high: t.highPrice, low: t.lowPrice, last: t.tradePrice, vol: t.accTradeVolume, src: 'daum' };
            nDaum++;
          }
        } catch (e) {
          daumHealth.record(false, dMode);
          daumDown = true;
        }
      }
      if (daumDown && !rec) {
        const nMode = naverHealth.acquire();
        if (nMode !== 'skip') {
          try {
            const rows = await naverDays(s.code, 2, requestOpts(nMode));
            naverHealth.record(true, nMode);
            has = rows.length > 0;
            const t = rows[rows.length - 1];
            if (t && t[0] === today && +t[1] > 0) {
              rec = { name: s.name, prev: rows.length > 1 ? +rows[rows.length - 2][4] : null, open: +t[1], high: +t[2], low: +t[3], last: +t[4], vol: +t[5], src: 'naver' };
              nNaver++;
            }
          } catch (e) {
            naverHealth.record(false, nMode);
          }
        }
      }
      if (has) ok++;
      if (rec) { rec.gap = rec.prev ? Math.round((rec.open / rec.prev - 1) * 1000) / 10 : null; result[s.code] = rec; traded++; }
    } catch (e) { /* skip */ }
    done++;
    if (done % 500 === 0) console.log('progress', done, 'ok', ok, 'traded', traded, 'elapsed_s', Math.round((Date.now() - collectStart) / 1000));
  }
}
await Promise.all(Array.from({ length: 20 }, worker));
const collectS = Math.round((Date.now() - collectStart) / 1000);
const unattempted = stocks.length - done; // never attempted: the collection budget ran out first
console.log('ok', ok, 'traded today', traded, 'daum', nDaum, 'naver', nNaver, 'elapsed_s', collectS);
if (unattempted > 0) {
  console.error('collection budget (' + COLLECT_BUDGET_MS / 60000 + ' min) ran out with', unattempted, 'listings not attempted');
}

// Never let a thin snapshot (0 trades, half the listings missing) replace a good one.
const judge = judgeSnapshot({ total: stocks.length, ok, traded, today, existing });
if (judge.action !== 'write') {
  console.error('not publishing:', judge.reason);
  process.exit(judge.action === 'skip' ? 0 : 1);
}

await mkdir('out', { recursive: true });
await writeFile('out/open.json', JSON.stringify({
  date: today,
  fetched_kst: kstNow().toISOString().slice(0, 19).replace('T', ' '),
  market_open: traded > 500,
  source: { daum: nDaum, naver_fallback: nNaver },
  note: 'prev = previous official close (KRX regular session). gap = open / prev - 1 (%). high/low/last/vol are as of fetched_kst. src naver: prev may include after-hours trading.',
  count: traded,
  stocks: result,
}));
