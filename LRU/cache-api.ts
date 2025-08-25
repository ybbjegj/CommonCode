/**
 * @file CacheApi.ts
 * @description
 * This file provides a simplified wrapper around the browser's Cache Storage API.
 * It supports caching JSON objects/arrays and plain strings, with optional Zod schema validation.
 * Includes helper functions for safe parsing and plain object detection.
 *
 * Features:
 * 1. Simplifies Cache Storage operations: get, set, delete, clear.
 * 2. Supports JSON objects/arrays and strings.
 * 3. Optional Zod schema validation for type safety.
 * 4. Debug mode logs errors/warnings.
 *
 * Notes:
 * - Currently uses unlimited cache storage without TTL or automatic expiration.
 * - you'd better to use LRU cache for large datasets.
 */
/* eslint-disable no-console */
import { ZodType } from "zod";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function safeParse<T, TSchema extends ZodType<T> = ZodType<T>>(
  data: string | null,
  schema?: TSchema,
): T | null {
  if (data === null) {
    return null;
  }

  try {
    const parsed = JSON.parse(data);
    if (schema) {
      const result = schema.safeParse(parsed);
      return result.success ? result.data : null;
    }
    return parsed as unknown as T;
  } catch {
    return schema ? null : (data as unknown as T);
  }
}
const CACHE_PREFIX = "__cache_api__";
export class CacheApi<T, TSchema extends ZodType<T> = ZodType<T>> {
  private name: string;
  private basePath: string = `/${CACHE_PREFIX}/${this.cachePrefix}/item`;

  constructor(
    private readonly cachePrefix: string,
    private readonly dataSchema?: TSchema,
    private readonly debugMode: boolean = false,
  ) {
    if (!cachePrefix.trim()) {
      throw new Error("cachePrefix must be a non-empty string");
    }
    this.name = `${CACHE_PREFIX}-${cachePrefix}`;
  }

  private get cache(): Promise<Cache> {
    return caches.open(this.name);
  }

  private normalizeKeyToUrl(key: string): string {
    // Normalize the key to a URL-friendly format since caches API has cross-origin limitations, so we need to include the origin and base path.
    return `${window.location.origin}${this.basePath}/${encodeURIComponent(key)}`;
  }

  async get(key: string): Promise<T | null> {
    try {
      const cache = await this.cache;
      const request = new Request(this.normalizeKeyToUrl(key));
      const response = await cache.match(request);
      if (!response) {
        return null;
      }
      // The body of a Fetch API Response can only be read once (via .text(), .json(), etc.).
      // If we try to read it multiple times, it will throw "Body is unusable: Body has already been read".
      // To safely read the body for debugging, parsing, or multiple operations, we clone the Response.
      // The cloned Response has its own independent body, allowing us to consume it without affecting the original.

      const clone = response.clone();
      const text = await clone.text();
      const contentType = clone.headers.get("Content-Type");

      if (contentType?.includes("application/json")) {
        return safeParse<T, TSchema>(text, this.dataSchema);
      }
      return text as unknown as T;
    } catch (err) {
      if (this.debugMode) {
        console.error("[CacheApi get error]", err);
      }
      return null;
    }
  }

  async set(key: string, value: T): Promise<void> {
    try {
      const cache = await this.cache;
      const isJson =
        value !== null && (Array.isArray(value) || isPlainObject(value));
      const body = isJson ? JSON.stringify(value) : String(value);
      const contentType = isJson ? "application/json" : "text/plain";

      const request = new Request(this.normalizeKeyToUrl(key));
      const response = new Response(body, {
        headers: { "Content-Type": contentType },
      });

      await cache.put(request, response.clone());
    } catch (err) {
      if (this.debugMode) {
        console.error("[CacheApi set error]", err);
      }
    }
  }

  async delete(key: string): Promise<void> {
    try {
      const cache = await this.cache;
      await cache.delete(this.normalizeKeyToUrl(key));
    } catch (err) {
      if (this.debugMode) {
        console.warn(`[CacheApi delete error] key=${key}`, err);
      }
    }
  }

  async clear(): Promise<void> {
    try {
      await caches.delete(this.name);
    } catch (err) {
      if (this.debugMode) {
        console.warn(`[CacheApi clear error] cache=${this.name}`, err);
      }
    }
  }
}
