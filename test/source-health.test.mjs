// Unit tests for the open.mjs source circuit breaker: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceHealth } from '../source-health.mjs';

function make(opts = {}) {
  let t = 0;
  const h = new SourceHealth({ now: () => t, ...opts });
  return { h, advance: (ms) => { t += ms; } };
}

test('source-health: a healthy source keeps getting normal calls', () => {
  const { h } = make();
  for (let i = 0; i < 50; i++) {
    assert.equal(h.acquire(), 'normal');
    h.record(true);
  }
  assert.equal(h.degraded, false);
});

test('source-health: degrades once 10 of the recent requests fail (2026-12-16 Daum outage)', () => {
  const { h } = make();
  for (let i = 0; i < 9; i++) {
    assert.equal(h.acquire(), 'normal');
    h.record(false);
  }
  assert.equal(h.degraded, false); // fewer than minSamples yet
  assert.equal(h.acquire(), 'normal');
  h.record(false);
  assert.equal(h.degraded, true);
  assert.equal(h.acquire(), 'skip'); // remaining listings go straight to Naver
});

test('source-health: a degraded source is skipped during cooldown, then one probe is allowed', () => {
  const { h, advance } = make();
  for (let i = 0; i < 10; i++) {
    h.acquire();
    h.record(false);
  }
  assert.equal(h.acquire(), 'skip');
  assert.equal(h.acquire(), 'skip'); // no extra probes while cooldown has not passed
  advance(29999);
  assert.equal(h.acquire(), 'skip');
  advance(1);
  assert.equal(h.acquire(), 'probe');
  assert.equal(h.acquire(), 'skip'); // only one probe in flight
  h.record(true, 'probe');
  assert.equal(h.degraded, false);
  assert.equal(h.acquire(), 'normal');
});

test('source-health: a failed probe stays degraded for another cooldown', () => {
  const { h, advance } = make();
  for (let i = 0; i < 10; i++) {
    h.acquire();
    h.record(false);
  }
  advance(30000);
  assert.equal(h.acquire(), 'probe');
  h.record(false, 'probe');
  assert.equal(h.degraded, true);
  assert.equal(h.acquire(), 'skip');
  advance(29999);
  assert.equal(h.acquire(), 'skip');
  advance(1);
  assert.equal(h.acquire(), 'probe');
});

test('source-health: a 50% failure rate is not enough to degrade (must exceed badShare)', () => {
  const { h } = make();
  for (let i = 0; i < 10; i++) {
    h.acquire();
    h.record(i % 2 === 0);
  }
  assert.equal(h.degraded, false);
});

test('source-health: late successes from in-flight requests do not undo a degradation', () => {
  const { h } = make();
  for (let i = 0; i < 10; i++) {
    h.acquire();
    h.record(false);
  }
  assert.equal(h.degraded, true);
  h.record(true);
  assert.equal(h.degraded, true);
});

test('source-health: the sliding window forgets old failures once it is full', () => {
  const { h } = make({ minSamples: 20 }); // evaluate only once the 20-request window is full
  for (let i = 0; i < 9; i++) {
    h.acquire();
    h.record(false);
  }
  for (let i = 0; i < 16; i++) {
    h.acquire();
    h.record(true);
  }
  // 9 failures + 16 successes: the oldest 5 are trimmed, so 4 of 20 (20%) remain bad.
  assert.equal(h.degraded, false);
});

test('source-health: abstain ignores a listing the source does not carry (Daum 400 for ETNs)', () => {
  const { h } = make();
  for (let i = 0; i < 30; i++) {
    assert.equal(h.acquire(), 'normal');
    h.abstain('normal');
  }
  assert.equal(h.degraded, false);
  assert.equal(h.results.length, 0); // it is not counted as either success or failure
});

test('source-health: a probe that lands on a missing listing keeps the source degraded and frees the probe slot', () => {
  const { h, advance } = make();
  for (let i = 0; i < 10; i++) {
    h.acquire();
    h.record(false);
  }
  advance(30000);
  assert.equal(h.acquire(), 'probe');
  h.abstain('probe');
  assert.equal(h.degraded, true); // nothing showed the source is back
  assert.equal(h.acquire(), 'probe'); // the slot was freed, so the next listing probes right away
});

test('source-health: the cooldown is configurable', () => {
  const { h, advance } = make({ cooldownMs: 5000 });
  for (let i = 0; i < 10; i++) {
    h.acquire();
    h.record(false);
  }
  advance(4999);
  assert.equal(h.acquire(), 'skip');
  advance(1);
  assert.equal(h.acquire(), 'probe');
});
