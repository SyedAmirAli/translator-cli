import pg from 'pg';
import { env } from '../config/env.js';

const { Pool } = pg;

let pool: pg.Pool | null = null;

export function getPool() {
  if (!env.DATABASE_URL) return null;

  pool ??= new Pool({
    connectionString: env.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 2_000,
  });

  return pool;
}

export async function pingPostgres() {
  const db = getPool();
  if (!db) return 'not_configured';

  try {
    await db.query('select 1');
    return 'ok';
  } catch {
    return 'unavailable';
  }
}

export async function ensureVectorExtension() {
  const db = getPool();
  if (!db) throw new Error('DATABASE_URL is not configured');
  await db.query('create extension if not exists vector');
}
