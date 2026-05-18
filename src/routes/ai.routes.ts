import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { streamOllamaGenerate } from '../lib/ollama.js';

const generateSchema = z.object({
  prompt: z.string().min(1),
  model: z.string().optional(),
  system: z.string().optional(),
});

export async function registerAiRoutes(app: FastifyInstance) {
  app.post('/api/ai/ollama/stream', async (request, reply) => {
    const input = generateSchema.parse(request.body);

    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });

    try {
      for await (const token of streamOllamaGenerate(input)) {
        reply.raw.write(`data: ${JSON.stringify({ token })}\n\n`);
      }
      reply.raw.write('event: done\ndata: {}\n\n');
    } catch (error) {
      reply.raw.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`);
    } finally {
      reply.raw.end();
    }
  });
}
