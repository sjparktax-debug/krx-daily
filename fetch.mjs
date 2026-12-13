// Daily OHLCV (last ~300 trading days, KRX regular session) for all KOSPI/KOSDAQ items. Source: Daum Finance, fallback Naver.
import { mkdir, writeFile } from 'node:fs/promises';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const REQUEST_TIMEOUT_MS = 15000; // per request, so one slow endpoint cannot use up the 40 min job timeout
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

const today = kstNow().toISOString().slice(0, 10).replace(/-/g, '');
const stocks = [...(await list('KOSPI', false)), ...(await list('KOSDAQ', false))];
console.log('listed', stocks.length);
await mkdir('out/d', { recursive: true });

let ok = 0, latest = '', nDaum = 0, nNaver = 0;
const failed = [];
let idx = 0;
async function worker() {
  while (idx < stocks.length) {
    const s = stocks[idx++];
    try {
      let rows, src = 'daum';
      try {
        const d = await daumDays(s.code, 300);
        rows = d.map((x) => [x.date.slice(0, 10).replace(/-/g, ''), x.openingPrice, x.highPrice, x.lowPrice, x.tradePrice, x.accTradeVolume, Math.round(x.accTradePrice || 0)]).reverse();
        if (!rows.length) throw new Error('empty');
      } catch (e) {
        src = 'naver';
        rows = (await naverDays(s.code, 300)).map((r) => [r[0], +r[1], +r[2], +r[3], +r[4], +r[5], Math.round(+r[4] * +r[5])]);
      }
      // today's bar is never final here (after-hours trading keeps changing it), so it is always dropped
      rows = rows.filter((r) => r[0] !== today && r[4] > 0);
      if (!rows.length) throw new Error('empty');
      await writeFile('out/d/' + s.code + '.csv', 'date,open,high,low,close,volume,value\n' + rows.map((r) => r.join(',')).join('\n') + '\n');
      s.last = rows[rows.length - 1][0]; s.n = rows.length; s.src = src;
      if (s.last > latest) latest = s.last;
      if (src === 'daum') nDaum++; else nNaver++;
      ok++;
    } catch (e) { failed.push(s.code); }
  }
}
await Promise.all(Array.from({ length: 6 }, worker));
console.log('ok', ok, 'daum', nDaum, 'naver', nNaver, 'failed', failed.length, 'latest', latest);
if (stocks.length < 2000 || ok < stocks.length * 0.9) { console.error('too many failures'); process.exit(1); }

const index = {
  updated_kst: kstNow().toISOString().slice(0, 16).replace('T', ' '),
  latest_date: latest,
  count: ok,
  source: { daum: nDaum, naver_fallback: nNaver },
  failed,
  columns: 'date,open,high,low,close,volume,value',
  note: 'KRX regular session. close = official closing price, value = trading value in KRW. Rows with src naver use after-hours-inclusive close and value = close*volume.',
  stocks: stocks.filter((s) => s.n).map((s) => ({ code: s.code, name: s.name, market: s.market, type: s.type, last: s.last, n: s.n, src: s.src })),
};
await writeFile('out/index.json', JSON.stringify(index));
await writeFile('out/names.csv', 'code,name,market,last\n' + index.stocks.map((s) => [s.code, s.name.replace(/,/g, ' '), s.market, s.last].join(',')).join('\n') + '\n');
