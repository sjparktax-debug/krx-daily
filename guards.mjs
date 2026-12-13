// Pure decision helpers for open.mjs. No I/O in here, so every rule below can be unit-tested
// (see test/guards.test.mjs).

// Snapshot time: 09:01:30 KST, about 90 s after the 09:00 open, when every listing has printed
// its opening price but the snapshot is still an opening snapshot.
export const TARGET_KST = { hour: 9, minute: 1, second: 30 };

// A job that starts earlier than this waits nothing and gives up: collecting that far ahead of the
// open would snapshot a closed market.
export const MAX_WAIT_MS = 2 * 3600 * 1000;

// Fewer listings than this means the listing call itself is broken.
export const MIN_LISTINGS = 2000;

// More than this share of listings without daily bars means the sources are broken, not the market.
export const MAX_FAIL_RATIO = 0.2;

// Fewer listings than this share with an opening price means the snapshot is not usable.
export const MIN_TRADED_RATIO = 0.5;

// Should this run wait for the target time, collect right away, or give up?
export function planWait(nowMs, targetMs, maxWaitMs = MAX_WAIT_MS) {
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) return { action: 'collect', waitMs: 0 };
  if (remainingMs > maxWaitMs) return { action: 'skip', waitMs: remainingMs };
  return { action: 'wait', waitMs: remainingMs };
}

// True when a usable snapshot for the same day is already on the open branch, so this run (e.g. a
// backup or a duplicate manual dispatch) has nothing to add.
export function alreadyPublished(existing, today, total, minTradedRatio = MIN_TRADED_RATIO) {
  return (
    !!existing &&
    existing.date === today &&
    Number(existing.count || 0) >= Math.ceil(total * minTradedRatio)
  );
}

// May the collected snapshot replace the one on the open branch?
//   write - publish it
//   skip  - nothing usable/needed; leave the published snapshot alone and exit successfully
//   fail  - the collection itself is broken; exit non-zero
export function judgeSnapshot({
  total,
  ok,
  traded,
  today,
  existing,
  minListings = MIN_LISTINGS,
  maxFailRatio = MAX_FAIL_RATIO,
  minTradedRatio = MIN_TRADED_RATIO,
}) {
  const minTraded = Math.ceil(total * minTradedRatio);
  if (total < minListings) {
    return { action: 'fail', reason: 'only ' + total + ' listings returned' };
  }
  if (ok < total * (1 - maxFailRatio)) {
    return { action: 'fail', reason: 'no daily bars for ' + (total - ok) + ' of ' + total + ' listings' };
  }
  // 0 trades means a closed market (holiday, pre-market, source not updated yet) - not a snapshot.
  if (traded === 0) {
    return { action: 'skip', reason: 'no trades today (market holiday or data not ready); keeping the published snapshot' };
  }
  if (traded < minTraded) {
    return {
      action: 'fail',
      reason: 'only ' + traded + ' of ' + total + ' listings have an opening price today (need ' + minTraded + ')',
    };
  }
  if (existing && existing.date === today && Number(existing.count || 0) >= traded) {
    return {
      action: 'skip',
      reason: 'a snapshot for ' + today + ' with ' + existing.count + ' listings is already published',
    };
  }
  return { action: 'write', minTraded };
}
