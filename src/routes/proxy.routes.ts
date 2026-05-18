import type { FastifyInstance } from 'fastify';
import { proxyAllowlist } from '../config/env.js';
import { fetchWithTimeout } from '../lib/http.js';

export async function registerProxyRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { url?: string } }>('/api/proxy', async (request, reply) => {
    if (!request.query.url) throw app.httpErrors.badRequest('Missing url query parameter');

    const target = new URL(request.query.url);
    if (!proxyAllowlist.includes(target.origin)) {
      throw app.httpErrors.forbidden('Target origin is not allowlisted');
    }

    const upstream = await fetchWithTimeout(target.toString());
    reply.code(upstream.status);
    reply.header('content-type', upstream.headers.get('content-type') ?? 'application/octet-stream');
    reply.header('cache-control', 'private, max-age=30');

    return reply.send(upstream.body);
  });
}
