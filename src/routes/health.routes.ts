import type { FastifyInstance } from 'fastify';
import { pingPostgres } from '../lib/postgres.js';
import { pingRedis } from '../lib/redis.js';

export async function registerHealthRoutes(app: FastifyInstance) {
  app.get('/health', async () => ({
    ok: true,
    uptime: process.uptime(),
    redis: await pingRedis(),
    postgres: await pingPostgres(),
  }));
}
