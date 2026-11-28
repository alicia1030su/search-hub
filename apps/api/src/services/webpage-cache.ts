import { createHash } from "node:crypto";
import {
  DEFAULT_WEB_MAX_CONTENT_CHARS,
  fetchWebpage,
  type WebpageReadResult,
} from "@search-hub/core";
import { normalizeUrl, SearchHubError, type Logger, type SafeFetch } from "@search-hub/shared";
import type { CacheService } from "./cache.js";

export const DEFAULT_WEBPAGE_CACHE_TTL_SECONDS = 60 * 60;
export const WEBPAGE_CACHE_FORMAT_VERSION = 1;
export const WEBPAGE_EXTRACTOR_VERSION = "markdown-v1";
export const WEBPAGE_CLASSIFIER_VERSION = "b5-v1";

export interface WebpageCacheKeyInput {
  url: string;
  render?: boolean;
  maxContentChars?: number;
  maxHtmlBytes?: number;
}

const CREDENTIAL_QUERY_KEY = /^(?:api_?key|token|access_?token|auth|authorization|signature|sig|password|passwd|secret|credential|key)$/i;

/** Canonical identity without fragments or credential-bearing URL parameters. */
export function normalizeWebpageCacheUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    throw new SearchHubError("validation_error", "Webpage URL must use HTTP(S) without credentials", { status: 400 });
  }
  if (hasCredentialQuery(parsed)) {
    throw new SearchHubError("validation_error", "Credential-bearing webpage URLs are not allowed", { status: 400 });
  }
  const normalized = normalizeUrl(rawUrl);
  if (!normalized) throw new TypeError("Webpage URL must use HTTP or HTTPS");
  return normalized;
}

function hasCredentialQuery(url: URL): boolean {
  return [...url.searchParams.keys()].some((key) => CREDENTIAL_QUERY_KEY.test(key));
}

export function buildWebpageCacheKey(input: WebpageCacheKeyInput): string {
  const url = normalizeWebpageCacheUrl(input.url);
  const fingerprint = {
    cacheFormatVersion: WEBPAGE_CACHE_FORMAT_VERSION,
    url: url.toString(),
    readMode: input.render === true ? "browser" : "http",
    maxContentChars: input.maxContentChars ?? DEFAULT_WEB_MAX_CONTENT_CHARS,
    maxHtmlBytes: input.maxHtmlBytes ?? null,
    extractorVersion: WEBPAGE_EXTRACTOR_VERSION,
    classifierVersion: WEBPAGE_CLASSIFIER_VERSION,
  };
  const canonical = JSON.stringify(fingerprint, Object.keys(fingerprint).sort());
  return `web:v1:${createHash("sha256").update(canonical).digest("hex")}`;
}

export function isCachedWebpageRead(value: unknown): value is WebpageReadResult {
  if (value === null || typeof value !== "object") return false;
  const result = value as Partial<WebpageReadResult>;
  return result.readStatus === "ok" && result.reasonCode === "ok" &&
    typeof result.requestedUrl === "string" && typeof result.finalUrl === "string" &&
    typeof result.content === "string" && typeof result.truncated === "boolean" &&
    typeof result.contentLength === "number" && result.contentLength === result.content.length &&
    (result.title === null || typeof result.title === "string") &&
    (result.author === null || typeof result.author === "string") &&
    (result.publishedAt === null || typeof result.publishedAt === "string");
}

interface WebpageFlight {
  promise: Promise<WebpageReadResult>;
  controller: AbortController;
  waiters: Set<symbol>;
}

/** In-flight coordination only; all cached content lives in SQLite. */
export class WebpageSingleFlight {
  private readonly flights = new Map<string, WebpageFlight>();

  constructor(private readonly maxFlights = 256) {}

  run(
    key: string,
    signal: AbortSignal | undefined,
    factory: (upstreamSignal?: AbortSignal) => Promise<WebpageReadResult>,
  ): Promise<WebpageReadResult> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    const existing = this.flights.get(key);
    if (existing) return this.addWaiter(existing, signal);
    if (this.flights.size >= this.maxFlights) return factory(signal);
    const flight: WebpageFlight = {
      promise: Promise.resolve(null as unknown as WebpageReadResult),
      controller: new AbortController(),
      waiters: new Set(),
    };
    flight.promise = factory(flight.controller.signal);
    this.flights.set(key, flight);
    const cleanup = (): void => {
      if (this.flights.get(key) === flight) this.flights.delete(key);
    };
    void flight.promise.then(cleanup, cleanup);
    return this.addWaiter(flight, signal);
  }

  private addWaiter(flight: WebpageFlight, signal?: AbortSignal): Promise<WebpageReadResult> {
    return new Promise((resolve, reject) => {
      const waiter = Symbol("webpage-waiter");
      flight.waiters.add(waiter);
      let settled = false;
      const finish = (): boolean => {
        if (settled) return false;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        flight.waiters.delete(waiter);
        return true;
      };
      const onAbort = (): void => {
        if (!finish()) return;
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        if (flight.waiters.size === 0) flight.controller.abort(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      if (settled) return;
      void flight.promise.then(
        (result) => { if (finish()) resolve(result); },
        (error: unknown) => { if (finish()) reject(error); },
      );
    });
  }
}

export interface WebReadServiceOptions {
  cache?: CacheService;
  logger?: Logger;
  ttlSeconds?: number;
  singleFlight?: WebpageSingleFlight;
}

export interface WebReadInput extends WebpageCacheKeyInput {
  url: string;
  timeoutMs?: number;
  skipCache?: boolean;
  refresh?: boolean;
}

export interface WebReadContext {
  signal?: AbortSignal;
  actor?: string;
  cache?: CacheService;
  fetch: SafeFetch;
}

export class WebReadService {
  private readonly singleFlight: WebpageSingleFlight;

  constructor(private readonly options: WebReadServiceOptions = {}) {
    const requestedTtl = options.ttlSeconds ?? DEFAULT_WEBPAGE_CACHE_TTL_SECONDS;
    if (!Number.isSafeInteger(requestedTtl) || requestedTtl < 1) throw new TypeError("Webpage cache TTL must be a positive integer");
    this.options.ttlSeconds = Math.min(requestedTtl, DEFAULT_WEBPAGE_CACHE_TTL_SECONDS);
    this.singleFlight = options.singleFlight ?? new WebpageSingleFlight();
  }

  async read(input: WebReadInput, context: WebReadContext): Promise<WebpageReadResult> {
    const url = normalizeWebpageCacheUrl(input.url);
    if (input.render === true) {
      throw new SearchHubError("validation_error", "Rendered webpage reading is not enabled", { status: 400 });
    }
    const cache = context.cache ?? this.options.cache;
    const bypass = input.skipCache === true || input.refresh === true;
    const canWrite = input.skipCache !== true;
    let key: string | null = null;
    if (cache && canWrite) {
      try {
        key = buildWebpageCacheKey(input);
      } catch (error) {
        this.warn("webpage cache key construction failed", error);
      }
    }
    if (cache && !bypass && key) {
      try {
        const hit = cache.getJson<unknown>(key);
        if (hit && isCachedWebpageRead(hit.response)) return hit.response;
      } catch (error) {
        this.warn("webpage cache lookup failed", error);
      }
    }
    return this.singleFlight.run(key ?? `uncached:${crypto.randomUUID()}`, context.signal, async (upstreamSignal) => {
      const result = await fetchWebpage(url, {
        fetch: context.fetch,
        signal: upstreamSignal,
        timeoutMs: input.timeoutMs,
        maxContentChars: input.maxContentChars,
        maxHtmlBytes: input.maxHtmlBytes,
      });
      if (cache && canWrite && result.readStatus === "ok") {
        try {
          const writeKey = key ?? buildWebpageCacheKey(input);
          cache.putJson(writeKey, result, this.options.ttlSeconds!, "web_read", result.readStatus);
        } catch (error) {
          this.warn("webpage cache write failed", error);
        }
      }
      return result;
    });
  }

  private warn(message: string, error: unknown): void {
    this.options.logger?.warn({ err: error }, message);
  }
}
