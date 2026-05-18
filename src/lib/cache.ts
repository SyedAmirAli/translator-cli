import { LRUCache } from 'lru-cache';
import { getRedis } from './redis.js';

const memoryCache = new LRUCache<string, string>({
  max: 500,
  ttl: 60_000,
});

export async function getCached(key: string) {
  const redis = getRedis();
  if (redis) {
    try {
      if (redis.status === 'wait') await redis.connect();
      const value = await redis.get(key);
      if (value) return value;
    } catch {
      // Fall back to in-memory cache when Redis is offline.
    }
  }

  return memoryCache.get(key) ?? null;
}

export async function setCached(key: string, value: string, ttlSeconds: number) {
  memoryCache.set(key, value, { ttl: ttlSeconds * 1000 });

  const redis = getRedis();
  if (!redis) return;

  try {
    if (redis.status === 'wait') await redis.connect();
    await redis.set(key, value, 'EX', ttlSeconds);
  } catch {
    // In-memory cache already holds the value for local development.
  }
}
