// Unit tests for the fetch.mjs guards: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { kstMinuteOfDay, todayBarFinal, finalRows } from '../fetch-guards.mjs';

// A real epoch timestamp for 2026-12-16 (Wed) h:mm KST.
const kstAt = (h, m) => Date.UTC(2026, 11, 16, h, m) - 9 * 3600 * 1000;
const today = '20261216';
const row = (date, close, volume) => [date, close, close, close, close, volume, close * volume];

test('kstMinuteOfDay: KST wall clock, not UTC', () => {
  assert.equal(kstMinuteOfDay(kstAt(0, 0)), 0);
  assert.equal(kstMinuteOfDay(kstAt(15, 30)), 15 * 60 + 30);
  assert.equal(kstMinuteOfDay(kstAt(23, 59)), 23 * 60 + 59);
});

test('todayBarFinal: before the open and during the session today is not final', () => {
  assert.equal(todayBarFinal(kstAt(5, 30)), false);
  assert.equal(todayBarFinal(kstAt(9, 1)), false);
  assert.equal(todayBarFinal(kstAt(15, 29)), false);
});

test('todayBarFinal: daum is final once the regular session has closed', () => {
  assert.equal(todayBarFinal(kstAt(15, 40)), true);
  assert.equal(todayBarFinal(kstAt(21, 30)), true);
});

test('todayBarFinal: the naver fallback waits for after-hours trading to end', () => {
  assert.equal(todayBarFinal(kstAt(15, 40), 'naver'), false);
  assert.equal(todayBarFinal(kstAt(18, 9), 'naver'), false);
  assert.equal(todayBarFinal(kstAt(18, 10), 'naver'), true);
});

test('todayBarFinal: the settle buffer is configurable', () => {
  assert.equal(todayBarFinal(kstAt(15, 30), 'daum', 0), true);
  assert.equal(todayBarFinal(kstAt(15, 35), 'daum', 10), false);
});

test('finalRows: a morning run ends at the previous session (the reported bug)', () => {
  const rows = [row('20261214', 100, 10), row('20261215', 110, 20), row(today, 120, 30)];
  assert.deepEqual(finalRows(rows, { today, nowMs: kstAt(5, 30) }).map((r) => r[0]), ['20261214', '20261215']);
});

test('finalRows: an evening run keeps today bar (the reported bug)', () => {
  const rows = [row('20261214', 100, 10), row('20261215', 110, 20)];
  assert.deepEqual(finalRows(rows, { today, nowMs: kstAt(21, 30) }).map((r) => r[0]), ['20261214', '20261215']);
});

test("finalRows: Daum's pre-open placeholder for today (volume 0) is never kept", () => {
  // Daum prints a row dated today with the previous close and volume 0 before the open.
  const rows = [row('20261215', 110, 20), row(today, 110, 0)];
  assert.deepEqual(finalRows(rows, { today, nowMs: kstAt(5, 30) }).map((r) => r[0]), ['20261215']);
  assert.deepEqual(finalRows(rows, { today, nowMs: kstAt(21, 30) }).map((r) => r[0]), ['20261215']);
});

test('finalRows: a stock listed today keeps its single first bar after the close', () => {
  const rows = [row(today, 5000, 300)];
  assert.deepEqual(finalRows(rows, { today, nowMs: kstAt(21, 30) }), rows);
  // ... and is still empty before the close, as it was before this change.
  assert.deepEqual(finalRows(rows, { today, nowMs: kstAt(10, 0) }), []);
});

test('finalRows: naver today bar follows the after-hours cutoff', () => {
  const rows = [row('20261215', 110, 20), row(today, 120, 30)];
  assert.deepEqual(finalRows(rows, { today, nowMs: kstAt(16, 0), src: 'naver' }).map((r) => r[0]), ['20261215']);
  assert.deepEqual(finalRows(rows, { today, nowMs: kstAt(18, 10), src: 'naver' }).map((r) => r[0]), ['20261215', today]);
});

test('finalRows: a future-dated bar and a bar without a close are dropped', () => {
  const rows = [row('20261215', 110, 20), row('20261217', 130, 40), row('20261214', 0, 0)];
  assert.deepEqual(finalRows(rows, { today, nowMs: kstAt(21, 30) }).map((r) => r[0]), ['20261215']);
});
