import type { FastifyInstance } from 'fastify';
import { env } from '../config/env.js';
import { safeJoin, statFile, streamFile } from '../lib/filesystem.js';

export async function registerJsonRoutes(app: FastifyInstance) {
  app.get<{ Params: { name: string } }>('/api/json/:name', async (request, reply) => {
    const filePath = safeJoin(env.LARGE_JSON_DIR, request.params.name);
    const file = await statFile(filePath);
    const incomingEtag = request.headers['if-none-match'];

    reply.header('etag', file.etag);
    reply.header('content-type', 'application/json; charset=utf-8');
    reply.header('cache-control', 'public, max-age=60, s-maxage=86400, stale-while-revalidate=604800');
    reply.header('x-content-size', file.size);

    if (incomingEtag === file.etag) {
      return reply.code(304).send();
    }

    return reply.send(streamFile(filePath));
  });
}
