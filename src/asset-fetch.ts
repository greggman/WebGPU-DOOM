// Resilient asset fetching shared by the Render Pack loaders (upscaled textures,
// PBR maps, texture bundles). Backend-agnostic, no DOM dependencies.
//
// Static hosts such as GitHub Pages sit behind a CDN edge with a per-client
// burst limiter: a few thousand requests inside a short window are answered
// with HTTP 429 ("Rate limit exceeded", Retry-After: 0) for several minutes,
// and single files occasionally come back as transient 502/503s. A pack switch
// used to fire ~1,700 uncoordinated tile requests with no retry, so one such
// blip turned a whole pack into "Unavailable". This module routes every asset
// request through one shared gate that:
//   - caps the number of in-flight requests (default 6),
//   - retries 408/5xx responses and network errors with exponential backoff +
//     jitter (a `Retry-After` ≤ the backoff cap is honoured as a floor),
//   - shares one cooldown across all loaders on the page, so one failure pauses
//     every pending request instead of each one hammering the edge,
//   - trips a circuit breaker on 429 (for `Retry-After`, else 20 s) or after a
//     run of consecutive failures, during which requests fail fast with no
//     network traffic — a locked-out visitor's pack switch then fails in
//     milliseconds instead of extending the penalty window, and simply works
//     again once the breaker expires and they retry.
// Definitive client errors (404 etc.) are returned as-is so callers can treat
// the asset as missing (page = -1 fallback) without retrying.

export interface AssetFetchOptions {
  /** Total attempts including the first one (default 4). */
  maxAttempts?: number;
  /** Base delay in ms for the exponential backoff (default 400). */
  baseDelayMs?: number;
  /** Upper bound in ms for any single backoff / Retry-After wait (default 8000). */
  maxDelayMs?: number;
  /** Optional abort signal forwarded to fetch (aborts are rethrown, never retried). */
  signal?: AbortSignal;
}

export interface AssetFetchGateOptions {
  /** Maximum simultaneous requests through this gate (default 6). */
  maxInFlight?: number;
  /** Consecutive retryable failures (any URL) that trip the breaker (default 12). */
  tripThreshold?: number;
  /** Clock / timer / RNG seams for deterministic tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export const DEFAULT_MAX_IN_FLIGHT = 6;
export const DEFAULT_FETCH_ATTEMPTS = 4;
export const DEFAULT_BACKOFF_BASE_MS = 400;
export const DEFAULT_BACKOFF_MAX_MS = 8000;
/** Breaker duration for a 429 without a usable Retry-After (GitHub Pages sends `Retry-After: 0`). */
export const DEFAULT_RATE_LIMIT_PAUSE_MS = 20_000;
/** Longest breaker a server-provided Retry-After may request. */
export const MAX_RATE_LIMIT_PAUSE_MS = 120_000;
/** Breaker duration after `tripThreshold` consecutive failures (outage protection). */
export const DEFAULT_OUTAGE_PAUSE_MS = 10_000;
export const DEFAULT_TRIP_THRESHOLD = 12;

/** Statuses worth retrying: request timeout / too early / transient server errors. 429 is handled by the breaker. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 504);
}

/**
 * Parse a `Retry-After` header into milliseconds (null when absent, unparsable,
 * or non-positive — e.g. GitHub Pages sends `Retry-After: 0`, which carries no
 * useful timing and should fall back to our own backoff).
 */
export function parseRetryAfterMs(value: string | null | undefined, now: number = Date.now()): number | null {
  if (value === null || value === undefined) return null;
  const text = value.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const ms = Number(text) * 1000;
    return ms > 0 ? ms : null;
  }
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  const ms = at - now;
  return ms > 0 ? ms : null;
}

/** In-flight limiter + shared cooldown + circuit breaker; one instance is normally shared page-wide. */
export class AssetFetchGate {
  readonly maxInFlight: number;
  readonly tripThreshold: number;
  readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private inFlightCount = 0;
  private readonly waiters: Array<() => void> = [];
  private cooldownUntil = 0;
  private trippedUntil = 0;
  private tripStatus = 0;
  private consecutiveFailures = 0;

  constructor(opts: AssetFetchGateOptions = {}) {
    this.maxInFlight = Math.max(1, Math.floor(opts.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT));
    this.tripThreshold = Math.max(1, Math.floor(opts.tripThreshold ?? DEFAULT_TRIP_THRESHOLD));
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = opts.random ?? Math.random;
  }

  get inFlight(): number {
    return this.inFlightCount;
  }

  /** Milliseconds until the shared cooldown ends (0 when idle). */
  get cooldownRemainingMs(): number {
    return Math.max(0, this.cooldownUntil - this.now());
  }

  /** Milliseconds the circuit breaker stays open (0 when closed). */
  get trippedRemainingMs(): number {
    return Math.max(0, this.trippedUntil - this.now());
  }

  /** True while the breaker is open because the server answered 429 (vs. a generic outage trip). */
  get rateLimited(): boolean {
    return this.trippedRemainingMs > 0 && this.tripStatus === 429;
  }

  /** Extend the shared cooldown so every pending/new request waits at least `ms`. */
  cooldown(ms: number): void {
    if (!(ms > 0)) return;
    this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + ms);
  }

  /** Open the breaker for `ms`: requests fail fast (status `status`) without touching the network. */
  trip(ms: number, status: number): void {
    if (!(ms > 0)) return;
    const until = this.now() + Math.min(ms, MAX_RATE_LIMIT_PAUSE_MS);
    if (until >= this.trippedUntil) {
      this.trippedUntil = until;
      this.tripStatus = status;
    }
    this.consecutiveFailures = 0;
  }

  /** Close the breaker and forget the failure streak (e.g. after a user-initiated retry). */
  reset(): void {
    this.trippedUntil = 0;
    this.tripStatus = 0;
    this.consecutiveFailures = 0;
  }

  /**
   * Record a retryable failure (any URL). Returns the number of consecutive
   * failures; reaching `tripThreshold` opens the breaker for the outage pause.
   */
  noteFailure(status: number): number {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.tripThreshold) {
      this.trip(DEFAULT_OUTAGE_PAUSE_MS, status);
      return this.tripThreshold;
    }
    return this.consecutiveFailures;
  }

  noteSuccess(): void {
    this.consecutiveFailures = 0;
  }

  /** Synthetic fail-fast response while the breaker is open (never hits the network). */
  trippedResponse(): Response {
    const status = this.tripStatus || 429;
    return new Response(null, { status, statusText: `asset fetch paused ${Math.ceil(this.trippedRemainingMs / 1000)}s (breaker open)` });
  }

  /** Exponential backoff with jitter; a positive Retry-After acts as a floor. Both are capped. */
  backoffDelay(attempt: number, retryAfterMs: number | null, opts: AssetFetchOptions = {}): number {
    const base = opts.baseDelayMs ?? DEFAULT_BACKOFF_BASE_MS;
    const max = opts.maxDelayMs ?? DEFAULT_BACKOFF_MAX_MS;
    const jittered = base * 2 ** Math.max(0, attempt) * (0.5 + this.random());
    return Math.min(max, Math.max(jittered, retryAfterMs ?? 0));
  }

  /** Wait for the cooldown to pass and for a free slot. Always pair with release(). */
  async acquire(): Promise<void> {
    for (;;) {
      const wait = this.cooldownUntil - this.now();
      if (wait > 0) {
        await this.sleep(wait);
        continue;
      }
      if (this.inFlightCount < this.maxInFlight) {
        this.inFlightCount++;
        return;
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  release(): void {
    this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}

/** Page-wide default gate shared by every Render Pack loader. */
export const defaultAssetFetchGate = new AssetFetchGate();

/**
 * fetch() with in-flight limiting, shared cooldown, retry/backoff and a
 * circuit breaker.
 *
 * Resolves to the first OK response; to a definitive non-retryable response
 * (e.g. 404) immediately; to a 429 immediately (after opening the breaker,
 * unless its Retry-After is short enough to simply wait out); to a synthetic
 * fail-fast response while the breaker is open; or to the last failed response
 * once attempts are exhausted. Resolves to null when every attempt failed at
 * the network level.
 */
export async function fetchAsset(
  fetchImpl: typeof fetch,
  url: string,
  gate: AssetFetchGate = defaultAssetFetchGate,
  opts: AssetFetchOptions = {},
): Promise<Response | null> {
  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? DEFAULT_FETCH_ATTEMPTS));
  const maxDelayMs = opts.maxDelayMs ?? DEFAULT_BACKOFF_MAX_MS;
  let last: Response | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (gate.trippedRemainingMs > 0) return gate.trippedResponse();
    await gate.acquire();
    let res: Response | null = null;
    try {
      res = await fetchImpl(url, opts.signal ? { signal: opts.signal } : undefined);
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      res = null; // network-level failure: retry below
    } finally {
      gate.release();
    }
    if (res && res.ok) {
      gate.noteSuccess();
      return res;
    }
    if (res && !isRetryableStatus(res.status)) return res;
    last = res;

    const retryAfter = res ? parseRetryAfterMs(res.headers.get('retry-after'), gate.now()) : null;
    if (res && res.status === 429) {
      // Rate limited. A short, explicit Retry-After is worth waiting out once; anything
      // else (GitHub Pages: `Retry-After: 0`, minutes-long penalty) opens the breaker so
      // the remaining requests of this pack switch fail fast instead of piling on.
      if (retryAfter !== null && retryAfter <= maxDelayMs && attempt < maxAttempts - 1) {
        gate.cooldown(retryAfter);
        continue;
      }
      gate.trip(retryAfter ?? DEFAULT_RATE_LIMIT_PAUSE_MS, 429);
      return res;
    }
    gate.noteFailure(res?.status ?? 0);
    if (attempt === maxAttempts - 1) break;
    gate.cooldown(gate.backoffDelay(attempt, retryAfter, opts));
  }
  return last;
}
