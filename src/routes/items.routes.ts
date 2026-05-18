import type { FastifyInstance } from 'fastify';
import { clampLimit, decodeCursor, encodeCursor } from '../lib/pagination.js';

const demoItems = Array.from({ length: 250 }, (_, index) => {
  const id = String(250 - index).padStart(4, '0');
  return {
    id,
    title: `Demo item ${id}`,
    createdAt: new Date(Date.now() - index * 60_000).toISOString(),
  };
});

export async function registerItemRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { limit?: number; cursor?: string } }>('/api/items', async (request) => {
    const limit = clampLimit(Number(request.query.limit));
    const cursor = decodeCursor(request.query.cursor);
    const startIndex = cursor
      ? demoItems.findIndex((item) => item.id === cursor.id && item.createdAt === cursor.createdAt) + 1
      : 0;
    const page = demoItems.slice(Math.max(startIndex, 0), Math.max(startIndex, 0) + limit);
    const last = page.at(-1);

    return {
      data: page,
      pageInfo: {
        hasNextPage: startIndex + limit < demoItems.length,
        nextCursor: last ? encodeCursor({ id: last.id, createdAt: last.createdAt }) : null,
      },
    };
  });
}
