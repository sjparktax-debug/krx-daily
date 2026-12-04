// Fetch daily OHLCV (last 300 trading days) for all KOSPI/KOSDAQ items from Naver and write CSV files.
import { mkdir, writeFile } from 'node:fs/promises';

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, tries = 5) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: UA });
      if (r.ok) return r;
      last = new Error('HTTP ' + r.status);
    } catch (e) { last = e; }
    await sleep(700 * (i + 1));
  }
  throw new Error(url + ' : ' + last);
}

async function list(market) {
  const out = [];
  for (let p = 1; ; p++) {
    const j = await (await get('https://m.stock.naver.com/api/stocks/marketValue/' + market + '?page=' + p + '&pageSize=100')).json();
    const arr = j.stocks || [];
    for (const s of arr) out.push({ code: s.itemCode, name: s.stockName, market, type: s.stockEndType });
    if (!arr.length || p * 100 >= j.totalCount) break;
  }
  return out;
}

// Korea time now
const kst = new Date(Date.now() + 9 * 3600 * 1000);
const today = kst.toISOString().slice(0, 10).replace(/-/g, '');
const minutes = kst.getUTCHours() * 60 + kst.getUTCMinutes();
const dropToday = minutes < 15 * 60 + 45; // today's bar is not final before the close

async function bars(code) {
  const t = await (await get('https://fchart.stock.naver.com/sise.nhn?symbol=' + code + '&timeframe=day&count=300&requestType=0')).text();
  const rows = [...t.matchAll(/item data="([0-9|.]+)"/g)].map((m) => m[1].split('|'));
  return rows.filter((r) => r.length === 6 && !(dropToday && r[0] === today));
}

const stocks = [...(await list('KOSPI')), ...(await list('KOSDAQ'))];
console.log('listed', stocks.length);
await mkdir('out/d', { recursive: true });

let ok = 0, latest = '';
const failed = [];
let idx = 0;
async function worker() {
  while (idx < stocks.length) {
    const s = stocks[idx++];
    try {
      const rows = await bars(s.code);
      if (!rows.length) throw new Error('empty');
      await writeFile('out/d/' + s.code + '.csv', 'date,open,high,low,close,volume\n' + rows.map((r) => r.join(',')).join('\n') + '\n');
      s.last = rows[rows.length - 1][0];
      s.n = rows.length;
      if (s.last > latest) latest = s.last;
      ok++;
    } catch (e) { failed.push(s.code); }
  }
}
await Promise.all(Array.from({ length: 8 }, worker));
console.log('ok', ok, 'failed', failed.length, 'latest', latest);
if (stocks.length < 2000 || ok < stocks.length * 0.9) { console.error('too many failures'); process.exit(1); }

const index = {
  updated_kst: kst.toISOString().slice(0, 16).replace('T', ' '),
  latest_date: latest,
  count: ok,
  failed,
  columns: 'date,open,high,low,close,volume',
  stocks: stocks.filter((s) => s.n).map((s) => ({ code: s.code, name: s.name, market: s.market, type: s.type, last: s.last, n: s.n })),
};
await writeFile('out/index.json', JSON.stringify(index));
await writeFile('out/names.csv', 'code,name,market,last\n' + index.stocks.map((s) => [s.code, s.name.replace(/,/g, ' '), s.market, s.last].join(',')).join('\n') + '\n');
