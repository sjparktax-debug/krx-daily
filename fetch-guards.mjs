// Pure decision helpers for fetch.mjs. No I/O in here, so every rule can be unit-tested
// (see test/fetch-guards.test.mjs).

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
