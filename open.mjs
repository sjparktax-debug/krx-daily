// Snapshot of today's opening prices (taken about 09:01:30 KST) for all KOSPI/KOSDAQ stocks. Source: Daum Finance, fallback Naver.
import { mkdir, writeFile } from 'node:fs/promises';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kstNow = () => new Date(Date.now() + 9 * 3600 * 1000);

async function get(url, headers = {}, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers } });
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

const stocks = [...(await list('KOSPI', true)), ...(await list('KOSDAQ', true))];
console.log('listed', stocks.length);

// wait until 09:01:30 KST (the job is started early because scheduled runs can be delayed)
{
  const n = kstNow();
  const target = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), 9, 1, 30);
  const wait = target - n.getTime();
  if (wait > 0 && wait < 3 * 3600 * 1000) { console.log('waiting ms', wait); await sleep(wait); }
}

const today = kstNow().toISOString().slice(0, 10).replace(/-/g, '');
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
if (ok < stocks.length * 0.8) { console.error('too many failures'); process.exit(1); }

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
