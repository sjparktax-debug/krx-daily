// Snapshot of today's opening prices (taken about 09:01:30 KST) for all KOSPI/KOSDAQ stocks. Source: Daum Finance, fallback Naver.
import { mkdir, writeFile } from 'node:fs/promises';
import { TARGET_KST, planWait, alreadyPublished, judgeSnapshot } from './guards.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const REQUEST_TIMEOUT_MS = 15000; // per request, so one slow endpoint cannot use up the job timeout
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
async function daumDays(code, n) {
  const j = await (await get('https://finance.daum.net/api/quote/A' + code + '/days?perPage=' + n + '&page=1', { referer: 'https://finance.daum.net/quotes/A' + code })).json();
  return j.data || [];
}
// Naver daily bars (fallback). Note: the close includes after-hours trading, so it can differ from the official close.
async function naverDays(code, n) {
  const t = await (await get('https://fchart.stock.naver.com/sise.nhn?symbol=' + code + '&timeframe=day&count=' + n + '&requestType=0')).text();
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

const result = {};
let idx = 0, ok = 0, traded = 0, nDaum = 0, nNaver = 0;
async function worker() {
  while (idx < stocks.length) {
    const s = stocks[idx++];
    try {
      let rec = null, has = false;
      try {
        const d = await daumDays(s.code, 2);
        has = d.length > 0;
        const t = d[0];
        if (t && t.date.slice(0, 10).replace(/-/g, '') === today && t.openingPrice > 0) {
          rec = { name: s.name, prev: t.prevClosingPrice, open: t.openingPrice, high: t.highPrice, low: t.lowPrice, last: t.tradePrice, vol: t.accTradeVolume, src: 'daum' };
          nDaum++;
        }
      } catch (e) {
        const rows = await naverDays(s.code, 2);
        has = rows.length > 0;
        const t = rows[rows.length - 1];
        if (t && t[0] === today && +t[1] > 0) {
          rec = { name: s.name, prev: rows.length > 1 ? +rows[rows.length - 2][4] : null, open: +t[1], high: +t[2], low: +t[3], last: +t[4], vol: +t[5], src: 'naver' };
          nNaver++;
        }
      }
      if (has) ok++;
      if (rec) { rec.gap = rec.prev ? Math.round((rec.open / rec.prev - 1) * 1000) / 10 : null; result[s.code] = rec; traded++; }
    } catch (e) { /* skip */ }
  }
}
await Promise.all(Array.from({ length: 20 }, worker));
console.log('ok', ok, 'traded today', traded, 'daum', nDaum, 'naver', nNaver);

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
