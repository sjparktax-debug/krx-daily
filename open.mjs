// Snapshot of today's opening prices (taken about 09:05 KST) for all KOSPI/KOSDAQ stocks.
import { mkdir, writeFile } from 'node:fs/promises';

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kstNow = () => new Date(Date.now() + 9 * 3600 * 1000);

async function get(url, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: UA });
      if (r.ok) return r;
      last = new Error('HTTP ' + r.status);
    } catch (e) { last = e; }
    await sleep(500 * (i + 1));
  }
  throw new Error(url + ' : ' + last);
}

async function list(market) {
  const out = [];
  for (let p = 1; ; p++) {
    const j = await (await get('https://m.stock.naver.com/api/stocks/marketValue/' + market + '?page=' + p + '&pageSize=100')).json();
    const arr = j.stocks || [];
    for (const s of arr) if (s.stockEndType === 'stock') out.push({ code: s.itemCode, name: s.stockName, market });
    if (!arr.length || p * 100 >= j.totalCount) break;
  }
  return out;
}

const stocks = [...(await list('KOSPI')), ...(await list('KOSDAQ'))];
console.log('listed', stocks.length);

// wait until 09:05:20 KST (the job is started early because scheduled runs can be delayed)
{
  const n = kstNow();
  const target = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), 9, 5, 20);
  const wait = target - n.getTime();
  if (wait > 0 && wait < 3 * 3600 * 1000) { console.log('waiting ms', wait); await sleep(wait); }
}

const today = kstNow().toISOString().slice(0, 10).replace(/-/g, '');
const result = {};
let idx = 0, ok = 0, traded = 0;
async function worker() {
  while (idx < stocks.length) {
    const s = stocks[idx++];
    try {
      const t = await (await get('https://fchart.stock.naver.com/sise.nhn?symbol=' + s.code + '&timeframe=day&count=2&requestType=0')).text();
      const rows = [...t.matchAll(/item data="([0-9|.]+)"/g)].map((m) => m[1].split('|'));
      const last = rows[rows.length - 1];
      if (!last) continue;
      ok++;
      if (last[0] !== today) continue; // not traded yet today (or market closed)
      const prev = rows.length > 1 ? +rows[rows.length - 2][4] : null;
      const open = +last[1];
      result[s.code] = { name: s.name, prev, open, high: +last[2], low: +last[3], last: +last[4], vol: +last[5], gap: prev ? Math.round((open / prev - 1) * 1000) / 10 : null };
      traded++;
    } catch (e) { /* skip */ }
  }
}
await Promise.all(Array.from({ length: 16 }, worker));
console.log('ok', ok, 'traded today', traded);
if (ok < stocks.length * 0.8) { console.error('too many failures'); process.exit(1); }

await mkdir('out', { recursive: true });
await writeFile('out/open.json', JSON.stringify({
  date: today,
  fetched_kst: kstNow().toISOString().slice(0, 19).replace('T', ' '),
  market_open: traded > 500,
  note: 'gap = open / previous close - 1 (%). high/low/last/vol are as of fetched_kst.',
  count: traded,
  stocks: result,
}));
