import { Redis } from 'ioredis';
import { env } from '../config/env.js';

let client: Redis | null = null;

export function getRedis() {
  if (!env.REDIS_URL) return null;

  client ??= new Redis(env.REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });

  return client;
}

export async function pingRedis() {
  const redis = getRedis();
  if (!redis) return 'not_configured';

  try {
    if (redis.status === 'wait') await redis.connect();
    return await redis.ping();
  } catch {
    return 'unavailable';
  }
}
