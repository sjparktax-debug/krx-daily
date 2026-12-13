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

`open` only publishes a snapshot it can trust: a run that starts more than 2 hours before 09:01:30 gives up, and a run that finds 0 trades or an incomplete snapshot (fewer than half the listings, or more than 20% without daily bars) exits without touching the published `open.json`. A backup or manual run that finds a usable snapshot for the same day already published does nothing.

## Tests

    node --test test/
