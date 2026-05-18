import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import sensible from '@fastify/sensible';
import Fastify from 'fastify';
import { registerAiRoutes } from './routes/ai.routes.js';
import { registerHealthRoutes } from './routes/health.routes.js';
import { registerItemRoutes } from './routes/items.routes.js';
import { registerJsonRoutes } from './routes/json.routes.js';
import { registerProxyRoutes } from './routes/proxy.routes.js';

export async function createApp() {
  const app = Fastify({
    logger: {
      level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
    },
    bodyLimit: 10 * 1024 * 1024,
  });

  await app.register(sensible);
  await app.register(cors, { origin: true });
  await app.register(rateLimit, { max: 500, timeWindow: '1 minute' });

  await registerHealthRoutes(app);
  await registerJsonRoutes(app);
  await registerProxyRoutes(app);
  await registerAiRoutes(app);
  await registerItemRoutes(app);

  return app;
}
