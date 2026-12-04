interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export interface CacheStats {
  size: number;
  maxEntries: number;
  hits: number;
  misses: number;
  evictions: number;
  hitRate: number;
}

export class TtlCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(ttlMs: number, maxEntries = 300) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;

    const cleanup = setInterval(() => this.pruneExpired(), Math.max(ttlMs, 60_000));
    cleanup.unref();
  }

  get(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }

    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      this.misses += 1;
      return undefined;
    }

    // Refresh LRU order
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  set(key: string, value: T, customTtlMs?: number): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
        this.evictions += 1;
      }
    }

    this.store.set(key, {
      value,
      expiresAt: Date.now() + (customTtlMs ?? this.ttlMs),
    });
  }

  pruneExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.store.entries()) {
      if (now > entry.expiresAt) {
        this.store.delete(key);
      }
    }
  }

  async getOrLoad<R extends T>(
    key: string,
    loader: () => Promise<R>,
    shouldCache: (value: R) => boolean = () => true
  ): Promise<{ value: R; cacheHit: boolean }> {
    const cached = this.get(key) as R | undefined;
    if (cached !== undefined) {
      return { value: cached, cacheHit: true };
    }

    const existingPromise = this.inFlight.get(key) as Promise<R> | undefined;
    if (existingPromise) {
      const value = await existingPromise;
      return { value, cacheHit: false };
    }

    const promise = loader()
      .then((result) => {
        if (shouldCache(result)) {
          this.set(key, result);
        }
        return result;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    const value = await promise;
    return { value, cacheHit: false };
  }

  stats(): CacheStats {
    const total = this.hits + this.misses;
    return {
      size: this.store.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      hitRate: total > 0 ? Math.round((this.hits / total) * 1000) / 10 : 0,
    };
  }
}

export const searchCache = new TtlCache<unknown>(5 * 60 * 1000, 300);
export const chaptersCache = new TtlCache<unknown>(15 * 60 * 1000, 300);
export const pagesCache = new TtlCache<unknown>(30 * 60 * 1000, 500);
