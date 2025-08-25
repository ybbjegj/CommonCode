import { ZodType } from "zod";

import { CacheApi } from "./cache-api";
import { LRUCacheOptions, ManagedLRUCache } from "./managed-lru-cache";

export abstract class BaseStorageLRU<T> {
  protected cache: ManagedLRUCache<T>;

  constructor(
    capacity: number,
    private readonly prefix: string,
    private readonly options?: LRUCacheOptions,
  ) {
    this.cache = new ManagedLRUCache<T>(
      capacity,
      this.prefix,
      {
        onSet: async (key, value) => {
          await this.setValue(key, value);
        },
        onDelete: async (key, type) => {
          await this.removeValue(key, type);
        },
        onClear: async (keys) => {
          await this.clearValues(keys);
        },
      },
      this.options,
    );
  }

  protected abstract setValue(key: string, value: T): Promise<void> | void;
  protected abstract getValue(key: string): Promise<T | null> | T | null;
  protected abstract removeValue(
    key: string,
    type: string,
  ): Promise<void> | void;
  protected abstract clearValues(keys: string[]): Promise<void> | void;

  async set(key: string, value: T, ttl?: number): Promise<void> {
    await this.cache.set(key, value, ttl);
  }

  async get(key: string): Promise<T | null> {
    const exists = await this.cache.get(key);
    if (!exists) {
      return null;
    }
    const result = await this.getValue(key);
    return result;
  }

  async delete(key: string): Promise<void> {
    await this.cache.delete(key);
  }

  async clear(): Promise<void> {
    await this.cache.clear();
  }

  async has(key: string): Promise<boolean> {
    return this.cache.has(key);
  }

  keys(): string[] {
    return this.cache.keys();
  }

  size(): number {
    return this.cache.size();
  }
}

export class CacheApiLRU<T> extends BaseStorageLRU<T> {
  private cacheApi: CacheApi<T>;
  constructor(
    capacity: number,
    prefix: string,
    options?: LRUCacheOptions,
    dataSchema?: ZodType<T>,
  ) {
    super(capacity, prefix, options);
    this.cacheApi = new CacheApi<T>(prefix, dataSchema);
  }

  protected async setValue(key: string, value: T): Promise<void> {
    await this.cacheApi.set(key, value);
  }

  protected async getValue(key: string): Promise<T | null> {
    return this.cacheApi.get(key);
  }

  protected async removeValue(key: string): Promise<void> {
    await this.cacheApi.delete(key);
  }

  protected async clearValues(keys: string[]): Promise<void> {
    for (const key of keys) {
      await this.cacheApi.delete(key);
    }
  }
}
