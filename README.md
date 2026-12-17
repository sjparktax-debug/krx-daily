# krx-daily
KOSPI/KOSDAQ daily OHLCV snapshot (auto-updated)

## Branches

- `data` — `index.json`, `names.csv` and `d/<code>.csv` (last ~300 trading days, KRX regular session), rebuilt by `update` (`fetch.mjs`).
- `open` — `open.json`, today's opening prices and gaps for every KOSPI/KOSDAQ stock, rebuilt by `open` (`open.mjs`). Each branch always holds a single commit.

## Schedule (KST)

| Workflow | When |
| --- | --- |
| `open` | 07:30 and 08:40 Mon–Fri. The job sleeps until 09:01:30, so GitHub's scheduled-run delay does not move the snapshot. |
| `update` | 05:30, 06:50 and 21:30 Mon–Fri |

`update` (`fetch.mjs`) writes today's bar only once it is final: from 15:40 KST for Daum (regular-session close) and from 18:10 KST for the Naver fallback (after after-hours trading). A run before that ends at the previous session. Daum's placeholder row for today (the previous close with volume 0, printed before the open) is never written, and a stock listed today gets its single first bar by the same rule. A run that keeps losing time to a slow source stops taking new listings after 30 minutes (`FETCH_BUDGET_MIN`) and exits without publishing, so the data branch keeps its previous snapshot instead of being replaced by a partial one.

`update` uses the same per-source circuit breaker as `open`: when more than half of a source's last ~20 requests fail, that source is skipped entirely and each listing goes straight to the other source, with one short probe every 30 s. While a source is healthy a request is capped at 10 s with 2 tries (one 5 s try for the probe), and 16 listings are fetched at once (`FETCH_WORKERS`). Daum answers HTTP 400 for codes it does not carry (every ETN, 362 listings), so that answer is not retried and does not count against Daum's health; those listings use the Naver fallback as before.

`open` only publishes a snapshot it can trust: a run that starts more than 2 hours before 09:01:30 gives up, and a run that finds 0 trades or an incomplete snapshot (fewer than half the listings, or more than 20% without daily bars) exits without touching the published `open.json`. A backup or manual run that finds a usable snapshot for the same day already published does nothing.

Because the opening snapshot is time-critical, each quote request is capped at 5 s (2 tries) and collection stops taking new listings after 10 minutes (`OPEN_BUDGET_MIN`). A circuit breaker per source skips Daum (or Naver) as soon as more than half of its last ~20 requests fail, falling back to the other source immediately and probing once every 30 s, so a down or throttled source cannot turn the run into hours of retries.

## Tests

    node --test test/
