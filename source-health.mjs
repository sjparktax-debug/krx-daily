// Circuit breaker for an upstream price source (Daum or Naver) used by open.mjs.
// Pure logic with an injectable clock, so every rule can be unit-tested (test/source-health.test.mjs).
//
// Why: open.mjs asks ~2,700 listings for today's opening price right after 09:00 KST. When a
// source is down or throttled (2026-12-16: Daum failed for every listing), retrying every
// listing with the full timeout turns the run into a 2-hour job and open.json is not published
// until mid-morning. While a source looks unhealthy this breaker skips it (the caller falls
// back to the other source immediately) and only lets one short probe through every cooldown.

export class SourceHealth {
  constructor({
    windowSize = 20,
    minSamples = 10,
    badShare = 0.5,
    cooldownMs = 30000,
    now = () => Date.now(),
    label = 'source',
    log = () => {},
  } = {}) {
    this.windowSize = windowSize;
    this.minSamples = minSamples;
    this.badShare = badShare;
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.label = label;
    this.log = log;
    this.results = [];
    this.degraded = false;
    this.nextProbeAt = 0;
    this.probeInFlight = false;
  }

  // 'normal': the source is healthy; call it with the normal timeout/retries.
  // 'probe':  the source looked down, but the cooldown has passed; allow one short attempt
  //           to see whether it is back.
  // 'skip':   the source looked down recently; do not call it, fall back to the other source.
  acquire() {
    if (!this.degraded) return 'normal';
    if (!this.probeInFlight && this.now() >= this.nextProbeAt) {
      this.probeInFlight = true;
      return 'probe';
    }
    return 'skip';
  }

  // The source answered, but this listing is one it does not carry (e.g. Daum's HTTP 400 for
  // every ETN). The source itself is reachable, yet the sample says nothing about its health:
  // in normal mode the sample is ignored; a probe that lands on such a listing frees the probe
  // slot (without clearing the degradation) so the next listing can probe right away.
  abstain(mode = 'normal') {
    if (mode === 'probe') this.probeInFlight = false;
  }

  record(ok, mode = 'normal') {
    const now = this.now();
    if (mode === 'probe') {
      this.probeInFlight = false;
      if (ok) {
        this.results = [];
        this.degraded = false;
        this.nextProbeAt = 0;
        this.log(this.label + ' health: probe succeeded - normal requests again');
      } else {
        this.nextProbeAt = now + this.cooldownMs;
        this.log(this.label + ' health: probe failed - still degraded');
      }
      return;
    }
    // Results of requests that were already in flight when the source degraded do not
    // flip it back; only a probe can.
    if (this.degraded) return;
    this.results.push(!!ok);
    if (this.results.length > this.windowSize) this.results.shift();
    const bad = this.results.filter((x) => !x).length;
    if (this.results.length >= this.minSamples && bad / this.results.length > this.badShare) {
      this.degraded = true;
      this.probeInFlight = false;
      this.nextProbeAt = now + this.cooldownMs;
      this.log(
        this.label + ' health: ' + bad + ' of ' + this.results.length + ' recent requests failed - ' +
          'skipping for ' + Math.round(this.cooldownMs / 1000) + 's, then one probe',
      );
    }
  }
}
