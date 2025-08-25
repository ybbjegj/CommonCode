// since the file need to print some log in debug mode, so disable no-console
/* eslint-disable no-console */
import { z } from "zod";

import { CacheApi } from "./cache-api";
import { MutexLock } from "./mutex-lock";

export type CacheEntryMeta = {
  key: string;
  expiry: number | null;
};

export type LRUCacheOptions = {
  debugMode?: boolean;
  /**
   * defaultTTL sets a default time-to-live (in milliseconds) for cache entries.
   *
   * - If a ttl is passed to set(), that value overrides defaultTTL.
   * - If no ttl is passed:
   *   - defaultTTL is used if provided
   *   - otherwise, the entry never expires (expiry = null)
   */
  defaultTTL?: number;
  /**
   * persist controls whether cache metadata is automatically persisted.
   *
   * When enabled:
   *   - Saves automatically with delay after each cache operation
   *   - Suitable for scenarios requiring state recovery after restart/refresh
   *
   * When disabled:
   *   - Only saves once during destroy()
   *   - Suitable for short-lived caches or performance-sensitive use cases
   *
   * Performance impact:
   *   - Enabling adds serialization and storage overhead
   *   - When disabled, runtime cache state may be lost after a page refresh
   */
  persist?:
    | {
        enabled: boolean;
        delay?: number;
      }
    | boolean;

  /**
   * autoCleanup controls scheduled cleanup of expired cache entries.
   *
   * - When enabled, a timer is started at instantiation to periodically
   *   remove expired items.
   * - intervalMs defines the cleanup interval in milliseconds (default if omitted).
   */
  autoCleanup?: {
    enabled: boolean;
    intervalMs?: number;
  };
  /**
   * allowLargeCapacity allows exceeding the default capacity limit (50).
   *
   * - By default, to ensure performance and lightweight usage, the capacity is limited to 50.
   * - When more keys are explicitly needed (e.g., 100+), set allowLargeCapacity = true.
   * - When enabled, note that:
   *   - The overhead of persistence and cleanup operations increases with larger capacity.
   *   - Lightweight performance is no longer guaranteed; suitable for large-data scenarios.
   *   - Performance testing is recommended.
   */
  allowLargeCapacity?: boolean;
};

// Zod schema for LRU metadata persistence
export const LRUMetaSchema = z.object({
  keys: z.array(z.string()),
  entries: z.record(
    z.object({
      key: z.string(),
      expiry: z.number().nullable(),
    }),
  ),
});

export type LRUMeta = z.infer<typeof LRUMetaSchema>;

export type LRUSyncCallbacks<T = unknown> = {
  onSet?: (key: string, value: T) => void | Promise<void>;
  onDelete?: (
    key: string,
    type: "delete" | "evict" | "expire",
    entryMeta?: CacheEntryMeta,
  ) => void | Promise<void>;
  onClear?: (keys: string[]) => void | Promise<void>;
  onGet?: (key: string) => void | Promise<void>;
  onLoad?: (key: string, meta?: LRUMeta) => void | Promise<void>;
  onPersist?: (meta: LRUMeta) => void | Promise<void>;
};

const PERSIST_DELAY_MS = 1000;
const AUTO_CLEANUP_INTERVAL_MS = 30000;
const DEFAULT_MAX_CAPACITY = 50;

/**
 * ManagedLRUCache<T>
 *
 * A Least-Recently-Used (LRU) cache class that manages keys and their expiration metadata.
 *
 * ### Key Features
 * This cache only manages keys and metadata. Actual values should be handled externally through event listeners.
 *
 * ### Core Features
 * 1. **LRU Eviction**: Automatically evicts the least recently used key when capacity is reached.
 * 2. **TTL Support**: Allows optional time-to-live (TTL) per key with configurable default TTL.
 * 3. **Event System**: Emits events for cache operations (`get`, `set`, `delete`, `evict`, `expire`, `load`, `persist`).
 * 4. **Optional Persistence**: Key order and expiration metadata can be persisted via `CacheApi`.
 * 5. **Auto Cleanup**: Periodically removes expired keys to prevent memory buildup.
 * 6. **Concurrency-Safe**: Uses `MutexLock` to ensure mutual exclusion for modifying operations.
 *
 * ### Design Limitations
 * - Only manages metadata (key + expiry), values are not stored internally
 * - `get(key)` returns a boolean indicating if the key exists and is not expired
 * - When persistence is enabled, key order and TTL are restored on restart, but values must be restored externally
 *
 * ### Performance Characteristics
 * - No direct performance overhead for large values (e.g., 64KB) as values are not stored internally
 * - Memory usage only relates to the number of keys, not the size of values
 *
 * ### Constructor Parameters
 * @template T - Type of the associated value (managed externally)
 */
export class ManagedLRUCache<T = unknown> {
  private innerMeta: Map<string, CacheEntryMeta> = new Map();
  private keyOrder: string[] = [];
  private cacheApi: CacheApi<LRUMeta>;
  private metaKey = "__lru_meta__";
  private cleanupInterval: NodeJS.Timeout | null = null;
  private cleanupRunning = false;
  private persistenceTimeout: NodeJS.Timeout | null = null;
  private mutex = new MutexLock("ManagedLRUCache");
  private loadingMetaPromise: Promise<Map<string, CacheEntryMeta>> | null =
    null;

  constructor(
    private readonly capacity: number,
    private readonly keyPrefix: string,
    private readonly syncCallbacks: LRUSyncCallbacks<T> = {},
    private readonly options: LRUCacheOptions = {},
  ) {
    if (capacity <= 0) {
      throw new Error("Capacity must be positive");
    }
    if (!keyPrefix.trim()) {
      throw new Error("Key prefix cannot be empty");
    }

    if (this.options.allowLargeCapacity) {
      this.capacity = capacity;
    } else {
      this.capacity = Math.min(capacity, DEFAULT_MAX_CAPACITY);
      if (options.debugMode && capacity > DEFAULT_MAX_CAPACITY) {
        console.warn(
          `Large cache capacity (${capacity}) may impact performance. fallback to ${DEFAULT_MAX_CAPACITY}.`,
        );
      }
    }

    this.cacheApi = new CacheApi(
      this.keyPrefix,
      LRUMetaSchema,
      options.debugMode,
    );

    if (options.autoCleanup && options.autoCleanup.enabled) {
      this.startCleanupTask(
        options.autoCleanup.intervalMs ?? AUTO_CLEANUP_INTERVAL_MS,
      );
    }
    void this.loadMetaFromStorage();
  }

  private get metadata(): Promise<Map<string, CacheEntryMeta>> {
    return this.loadMetaFromStorage();
  }

  private async loadMetaFromStorage(): Promise<Map<string, CacheEntryMeta>> {
    if (this.innerMeta.size > 0) {
      return this.innerMeta;
    }

    if (!this.loadingMetaPromise) {
      this.loadingMetaPromise = (async () => {
        // double-check
        if (this.innerMeta.size > 0) {
          return this.innerMeta;
        }

        const storedMeta = await this.cacheApi.get(this.metaKey);
        if (storedMeta) {
          this.keyOrder = storedMeta.keys;
          for (const [key, meta] of Object.entries(storedMeta.entries)) {
            this.innerMeta.set(key, meta);
          }

          await this.cleanupExpired();

          const persistenceData = this.preparePersistenceData();
          if (this.options.debugMode) {
            console.log(
              "[ManagedLRUCache] Loaded cache metadata:",
              this.metaKey,
              persistenceData,
            );
          }
          if (this.syncCallbacks.onLoad) {
            await this.syncCallbacks.onLoad(this.metaKey, persistenceData);
          }
        }

        return this.innerMeta;
      })();

      this.loadingMetaPromise.catch(console.error).finally(() => {
        this.loadingMetaPromise = null;
      });
    }

    return this.loadingMetaPromise;
  }

  private async removeKey(
    key: string,
    reason: "delete" | "evict" | "expire",
  ): Promise<void> {
    const metadata = await this.metadata;
    const meta = metadata.get(key);

    metadata.delete(key);

    const index = this.keyOrder.indexOf(key);
    if (index > -1) {
      this.keyOrder.splice(index, 1);
    }
    if (this.options.debugMode) {
      console.log("[ManagedLRUCache] delete cache:", key, reason);
    }
    if (this.syncCallbacks.onDelete) {
      await this.syncCallbacks.onDelete(key, reason, meta);
    }
  }

  private getPersistenceConfig(): { enabled: boolean; delay: number } {
    const { persist = true } = this.options;

    const enabled = typeof persist === "boolean" ? persist : persist.enabled;
    const delay =
      typeof persist === "boolean"
        ? PERSIST_DELAY_MS
        : (persist.delay ?? PERSIST_DELAY_MS);
    return {
      enabled,
      delay,
    };
  }

  private schedulePersistence(): void {
    const { enabled, delay } = this.getPersistenceConfig();
    if (!enabled) {
      return;
    }
    if (this.persistenceTimeout) {
      clearTimeout(this.persistenceTimeout);
    }

    this.persistenceTimeout = setTimeout(async () => {
      this.persistenceTimeout = null;
      try {
        const data = this.preparePersistenceData();
        await this.persistWithPreparedData(data);
      } catch (error) {
        if (this.options.debugMode) {
          console.error("Scheduled persistence error:", error);
        }
      }
    }, delay);
  }

  private moveKeyToEnd(key: string): void {
    const index = this.keyOrder.indexOf(key);
    if (index > -1) {
      this.keyOrder.splice(index, 1);
    }
    this.keyOrder.push(key);
  }

  private isExpired(meta: CacheEntryMeta, now: number = Date.now()): boolean {
    return meta.expiry !== null && now > meta.expiry;
  }

  private async evictLRU(): Promise<void> {
    if (this.keyOrder.length === 0) {
      return;
    }

    const oldestKey = this.keyOrder[0];
    if (oldestKey) {
      await this.removeKey(oldestKey, "evict");
    }
  }

  private startCleanupTask(intervalMs: number): void {
    this.stopCleanupTask();
    this.cleanupInterval = setInterval(() => {
      this.cleanupExpired().catch((error) => {
        if (this.options.debugMode) {
          console.error("Cleanup task error:", error);
        }
      });
    }, intervalMs);
  }

  private stopCleanupTask(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  private async *validItems(): AsyncGenerator<[string, CacheEntryMeta]> {
    const metadata = await this.metadata;
    for (const key of this.keyOrder) {
      const meta = metadata.get(key);
      if (meta && !this.isExpired(meta)) {
        yield [key, meta];
      }
    }
  }

  async cleanupExpired(): Promise<number> {
    if (this.cleanupRunning) {
      return 0;
    }

    this.cleanupRunning = true;
    const expiredKeys = await this.getExpiredKeys();

    for (const key of expiredKeys) {
      await this.removeKey(key, "expire");
    }

    this.cleanupRunning = false;

    if (expiredKeys.length > 0) {
      this.schedulePersistence();
    }

    return expiredKeys.length;
  }

  async getExpiredKeys(): Promise<string[]> {
    const now = Date.now();
    const expiredKeys: string[] = [];

    const metadata = await this.metadata;

    for (const [key, meta] of metadata.entries()) {
      if (this.isExpired(meta, now)) {
        expiredKeys.push(key);
      }
    }

    return expiredKeys;
  }

  // #region Persistence
  // the below method prepares the data for persistence mainly resolve deadlock problem.
  // the deadlock reason is Nested calls of mutex lock
  private preparePersistenceData(): LRUMeta {
    return {
      keys: [...this.keyOrder],
      entries: Object.fromEntries(this.innerMeta.entries()),
    };
  }

  private async persistWithPreparedData(
    data: LRUMeta | null = null,
  ): Promise<void> {
    if (!data) {
      return;
    }

    try {
      await this.cacheApi.set(this.metaKey, data);
      if (this.options.debugMode) {
        console.log("[ManagedLRUCache] Persisting cache metadata:", data);
      }
      if (this.syncCallbacks.onPersist) {
        await this.syncCallbacks.onPersist(data);
      }
    } catch (error) {
      if (this.options.debugMode) {
        console.error("Persist with prepared data error:", error);
      }
    }
  }
  // #endregion

  async persistToStorage(): Promise<void> {
    await this.persistWithPreparedData(this.preparePersistenceData());
  }

  async get(key: string): Promise<boolean> {
    const result = await this.mutex.withLock(async () => {
      const metadata = await this.metadata;
      if (!metadata.has(key)) {
        return { exists: false, meta: null };
      }

      const meta = metadata.get(key)!;

      if (this.isExpired(meta)) {
        await this.removeKey(key, "expire");
        this.schedulePersistence();
        return { exists: false, meta };
      }

      this.moveKeyToEnd(key);
      this.schedulePersistence();

      if (this.options.debugMode) {
        console.log("[ManagedLRUCache] get cache:", key);
      }
      if (this.syncCallbacks.onGet) {
        await this.syncCallbacks.onGet(key);
      }
      return { exists: true, meta };
    });

    return result.exists;
  }

  async set(key: string, value: T, ttl?: number): Promise<void> {
    await this.mutex.withLock(async () => {
      const { defaultTTL } = this.options;
      let expiry: number | null;

      if (ttl !== undefined) {
        expiry = Date.now() + ttl;
      } else {
        expiry = defaultTTL ? Date.now() + defaultTTL : null;
      }
      const meta: CacheEntryMeta = {
        key,
        expiry,
      };

      const metadata = await this.metadata;

      if (metadata.has(key)) {
        metadata.set(key, meta);
        this.moveKeyToEnd(key);
      } else {
        if (this.keyOrder.length >= this.capacity) {
          await this.evictLRU();
        }
        metadata.set(key, meta);
        this.keyOrder.push(key);
      }
      this.schedulePersistence();
      if (this.options.debugMode) {
        console.log("[ManagedLRUCache] Setting cache:", key, value);
      }
      if (this.syncCallbacks.onSet) {
        await this.syncCallbacks.onSet(key, value);
      }

      return meta;
    });
  }

  async delete(key: string): Promise<boolean> {
    const result = await this.mutex.withLock(async () => {
      const metadata = await this.metadata;
      if (!metadata.has(key)) {
        return false;
      }

      await this.removeKey(key, "delete");
      this.schedulePersistence();

      return true;
    });

    return result;
  }

  async clear(): Promise<void> {
    await this.mutex.withLock(async () => {
      const keys = [...this.keyOrder];
      const metadata = await this.metadata;
      metadata.clear();
      this.keyOrder = [];

      if (this.options.debugMode) {
        console.log("[ManagedLRUCache] Clearing all cache", keys);
      }
      if (this.syncCallbacks.onClear) {
        await this.syncCallbacks.onClear(keys);
      }
      this.schedulePersistence();
    });
  }

  size(): number {
    return this.keyOrder.length;
  }

  keys(): string[] {
    return [...this.keyOrder];
  }

  async has(key: string): Promise<boolean> {
    const metadata = await this.metadata;
    return metadata.has(key);
  }

  async entries(): Promise<[string, CacheEntryMeta][]> {
    const result: Array<[string, CacheEntryMeta]> = [];
    for await (const entry of this.validItems()) {
      result.push(entry);
    }
    return result;
  }

  async values(): Promise<CacheEntryMeta[]> {
    const result: CacheEntryMeta[] = [];
    for await (const [, value] of this.validItems()) {
      result.push(value);
    }
    return result;
  }

  async destroy(): Promise<void> {
    this.stopCleanupTask();

    if (this.persistenceTimeout) {
      clearTimeout(this.persistenceTimeout);
    }
    const { enabled } = this.getPersistenceConfig();
    if (enabled) {
      await this.persistToStorage();
    }

    await this.mutex.withLock(async () => {
      this.keyOrder = [];
      this.innerMeta.clear();
    });
  }
}
