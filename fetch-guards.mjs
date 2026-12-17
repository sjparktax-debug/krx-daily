// Pure decision helpers for fetch.mjs. No I/O in here, so every rule can be unit-tested
// (see test/fetch-guards.test.mjs).

// --- Request policy for the daily update (fetch.mjs) ---
// update has a 30-minute budget for ~4,300 listings, and each response carries 300 daily bars
// (20 KB+), much more than open.mjs's 2-day quote. While a source looks healthy a request may
// take up to 10 s with 2 tries; while the circuit breaker has marked it degraded it gets a
// single 5 s probe.
export const FETCH_REQUEST_TIMEOUT_MS = 10000;
export const FETCH_PROBE_TIMEOUT_MS = 5000;
export const FETCH_NORMAL_TRIES = 2;
export const FETCH_PROBE_TRIES = 1;
export const FETCH_RETRY_BACKOFF_MS = 300;

// ~4,300 listings at 16 workers: a healthy Daum run stays a few minutes, and a full Naver
// fallback (about 1 s per listing) finishes in roughly 5 minutes, well inside the budget.
export const FETCH_WORKERS = 16;

// Request options for a source call, matching SourceHealth.acquire()'s 'normal' / 'probe'.
export function fetchRequestOpts(mode) {
  return mode === 'probe'
    ? { tries: FETCH_PROBE_TRIES, timeoutMs: FETCH_PROBE_TIMEOUT_MS }
    : { tries: FETCH_NORMAL_TRIES, timeoutMs: FETCH_REQUEST_TIMEOUT_MS };
}

// Backoff before each retry. There is no sleep after the last attempt: the old loop slept
// 600..2400 ms even after giving up, which added up across thousands of failing listings.
export function retryDelays(tries, backoffMs = FETCH_RETRY_BACKOFF_MS) {
  return Array.from({ length: Math.max(0, tries - 1) }, (_, i) => backoffMs * (i + 1));
}

// A 4xx answer other than 408/429 means the source does not serve this listing (Daum answers
// 400 for every ETN code). It will not change on a retry and says nothing about whether the
// source is up, so it is neither retried nor counted against the source's health.
export function isMissingListingStatus(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

// KRX regular session ends at 15:30 KST; after-hours single-price trading runs until 18:00.
export const REGULAR_CLOSE_KST = { hour: 15, minute: 30 };
export const AFTER_HOURS_CLOSE_KST = { hour: 18, minute: 0 };

// A source needs a few minutes after the close to settle the final bar of the day.
export const SETTLE_MINUTES = 10;

// Minutes since KST midnight for a real epoch timestamp.
export function kstMinuteOfDay(nowMs) {
  const n = new Date(nowMs + 9 * 3600 * 1000);
  return n.getUTCHours() * 60 + n.getUTCMinutes();
}

// Is a bar dated today final yet, for this source?
//   Daum builds its daily bar from the regular session, so today's bar is final once that
//   session has closed (15:30 + settle).
//   Naver's close includes after-hours trading, so its bar for today is only final once
//   after-hours trading has ended too (18:00 + settle).
// Before that, today's bar is still moving (Daum even prints a placeholder row for today with
// the previous close and volume 0 before the open, so it must not be trusted).
export function todayBarFinal(nowMs, src = 'daum', settleMinutes = SETTLE_MINUTES) {
  const close = src === 'naver' ? AFTER_HOURS_CLOSE_KST : REGULAR_CLOSE_KST;
  return kstMinuteOfDay(nowMs) >= close.hour * 60 + close.minute + settleMinutes;
}

// Drop the bars of this response that are not final.
//   rows: [date, open, high, low, close, volume, value], oldest first, date = YYYYMMDD
//   today: the KST date of this run
// Today's bar is kept only once it is final, and only when it has real trading - that keeps
// Daum's pre-open placeholder (volume 0) and a halted stock out of the file, while a stock
// listed today still gets its single first bar.
export function finalRows(rows, { today, nowMs, src = 'daum', settleMinutes = SETTLE_MINUTES }) {
  const keepToday = todayBarFinal(nowMs, src, settleMinutes);
  return rows.filter(
    (r) =>
      r[0] <= today && // a bar dated in the future is a source bug
      Number(r[4]) > 0 && // no close, no bar
      (r[0] !== today || (keepToday && Number(r[5]) > 0)),
  );
}
