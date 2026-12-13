// Unit tests for the open.mjs guards: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_WAIT_MS, planWait, alreadyPublished, judgeSnapshot } from '../guards.mjs';

// 2026-12-16 (Wed) in KST, written as UTC the way open.mjs compares them.
const kst = (h, m, s = 0) => Date.UTC(2026, 11, 16, h, m, s);
const target = kst(9, 1, 30);
const total = 2774;
const good = { total, ok: total - 3, traded: 2770, today: '20261216', existing: null };

test('planWait: a job started before the open waits until 09:01:30', () => {
  assert.deepEqual(planWait(kst(7, 30), target), { action: 'wait', waitMs: 91.5 * 60 * 1000 });
});

test('planWait: a delayed job (the reported bug) collects immediately', () => {
  assert.equal(planWait(kst(9, 7, 12), target).action, 'collect');
  assert.equal(planWait(kst(9, 23, 28), target).action, 'collect');
});

test('planWait: a job started hours early skips instead of snapshotting a closed market', () => {
  const plan = planWait(kst(5, 0), target);
  assert.equal(plan.action, 'skip');
  assert.ok(plan.waitMs > MAX_WAIT_MS);
});

test('alreadyPublished: a usable snapshot for today stops a duplicate run', () => {
  assert.equal(alreadyPublished({ date: '20261216', count: 2774 }, '20261216', total), true);
  assert.equal(alreadyPublished({ date: '20261215', count: 2774 }, '20261216', total), false);
  assert.equal(alreadyPublished({ date: '20261216', count: 0 }, '20261216', total), false);
  assert.equal(alreadyPublished(null, '20261216', total), false);
});

test('judgeSnapshot: a good run is published', () => {
  assert.equal(judgeSnapshot(good).action, 'write');
});

test('judgeSnapshot: 0 trades never replace the published snapshot (the reported bug)', () => {
  const judge = judgeSnapshot({ ...good, ok: total, traded: 0 });
  assert.equal(judge.action, 'skip');
  // 0 trades used to pass the "ok < 80%" check and overwrite open.json with count 0.
});

test('judgeSnapshot: a broken listing call fails', () => {
  assert.equal(judgeSnapshot({ ...good, total: 120, ok: 120, traded: 118 }).action, 'fail');
});

test('judgeSnapshot: sources down (no bars at all) fails', () => {
  assert.equal(judgeSnapshot({ ...good, ok: 0, traded: 0 }).action, 'fail');
});

test('judgeSnapshot: fewer than half the listings trading fails', () => {
  assert.equal(judgeSnapshot({ ...good, ok: total, traded: 1200 }).action, 'fail');
});

test('judgeSnapshot: an equal or larger snapshot for today is kept', () => {
  const existing = { date: '20261216', count: 2780, fetched_kst: '2026-12-16 09:01:44' };
  assert.equal(judgeSnapshot({ ...good, existing }).action, 'skip');
  assert.equal(judgeSnapshot({ ...good, existing: { ...existing, count: good.traded } }).action, 'skip');
});

test('judgeSnapshot: a today snapshot with fewer listings is replaced', () => {
  const existing = { date: '20261216', count: 1400, fetched_kst: '2026-12-16 09:12:00' };
  assert.equal(judgeSnapshot({ ...good, existing }).action, 'write');
});

test('judgeSnapshot: yesterday snapshot does not block today', () => {
  const existing = { date: '20261215', count: 2774, fetched_kst: '2026-12-15 09:01:40' };
  assert.equal(judgeSnapshot({ ...good, existing }).action, 'write');
});
