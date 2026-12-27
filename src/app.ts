import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUI from '@fastify/swagger-ui';
import {
  createJsonSchemaTransform,
  validatorCompiler,
  serializerCompiler,
  type ZodTypeProvider
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Store } from './db.js';
import type { Config } from './config.js';
import { actorBatch, authentication, credentials, registration } from './auth.js';
import {
  ApiError,
  activeSlots,
  check,
  coordinates,
  identifier,
  idParams,
  isOnline,
  location,
  point,
  roles,
  states
} from './model.js';
import { changeStatus, createInput, getOrder, placeOrder } from './orders.js';
import { paymentEvent, settle, signature, verifySignature } from './payments.js';
import { accept, getOffers, startWorker } from './dispatch.js';
import { tracking, view } from './tracking.js';
import { ask, classifyDelay } from './support.js';
import { routesFor } from './routes.js';

const limit = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } });
const publicRoute = { security: [] };
const accountResponse = z.object({ id: z.string(), token: z.string() });
const batchResponse = z.object({
  riders: z.array(accountResponse.extend({ capacity: z.number() })),
  restaurants: z.array(accountResponse),
  customers: z.array(accountResponse)
});
const offerList = z.object({
  offers: z.array(
    z.looseObject({
      offer_id: z.string(),
      order_id: z.string(),
      route_id: z.string(),
      pickup: coordinates,
      dropoff: coordinates
    })
  )
});
const supportResponse = z.object({
  answer: z.string(),
  order_id: z.string(),
  status: z.enum(states),
  intent: z.string(),
  delay_reason: z.string(),
  eta_seconds: z.number().nullable(),
  rider_location: coordinates.nullable(),
  tool_calls: z.array(z.string())
});
const orderResponse = z.looseObject({
  id: z.string(),
  status: z.enum(states),
  total: z.number(),
  paid: z.boolean(),
  rider_id: z.string().nullable(),
  rider_location: coordinates.nullable(),
  eta_seconds: z.number().nullable()
});

export async function buildApp(store: Store, env: Config, worker = true) {
  const app = Fastify({
    bodyLimit: 64 * 1024,
    trustProxy: (_ip, hop) => process.env.RENDER === 'true' && hop === 0,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    logger: process.env.NODE_ENV === 'production'
  }).withTypeProvider<ZodTypeProvider>();
  const auth = authentication(store, env);
  const live = tracking(store);
  const evaluation = env.ENABLE_EVAL === 'true';

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler((error: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) req.log.error({ error: error.name, route: req.routeOptions.url }, error.message);
    const code =
      error instanceof ApiError
        ? error.code
        : status === 429
          ? 'RATE_LIMITED'
          : status >= 500
            ? 'INTERNAL_ERROR'
            : 'INVALID_REQUEST';
    const message = status >= 500 ? 'Unable to process this request.' : error.message;
    reply.code(status).send({ error: { code, message } });
  });
  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).send({
      error: { code: 'NOT_FOUND', message: 'Route not found.' }
    })
  );
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer');
    reply.header('Cache-Control', 'no-store');
    return payload;
  });
  await app.register(cors, { origin: '*', methods: ['GET', 'POST', 'OPTIONS'] });
  await app.register(rateLimit, {
    max: 12_000,
    timeWindow: '1 minute',
    hook: 'preHandler',
    keyGenerator: (req) => req.user?.id ?? req.ip,
    errorResponseBuilder: () =>
      new ApiError(429, 'RATE_LIMITED', 'Too many requests. Please retry later.')
  });
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Live',
        version: '1.0.0',
        description:
          'Create actors, then use Authorize to switch JWTs. Money uses a single consistent unit, with up to two decimal places. All coordinates use decimal degrees. Errors carry error.code and error.message.'
      },
      components: {
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } }
      },
      security: [{ bearerAuth: [] }]
    },
    transform: createJsonSchemaTransform({
      skipList: ['/docs/', '/docs/json', '/docs/yaml', '/docs/*', '/docs/static/*']
    })
  });
  await app.register(swaggerUI, {
    routePrefix: '/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true, validatorUrl: null }
  });

  app.get(
    '/health',
    { schema: { ...publicRoute, tags: ['Service'], summary: 'Readiness check' } },
    async () => {
      await store.ping();
      return { status: 'ok', evaluation };
    }
  );
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  app.post(
    '/api/auth/register',
    {
      config: limit(10),
      schema: {
        ...publicRoute,
        tags: ['Accounts'],
        summary: 'Create a customer, restaurant or rider',
        body: registration
      }
    },
    async (req, reply) => reply.code(201).send(await auth.register(req.body))
  );
  app.post(
    '/api/auth/login',
    {
      config: limit(20),
      schema: { ...publicRoute, tags: ['Accounts'], summary: 'Issue a 12 hour token', body: credentials }
    },
    async (req) => auth.login(req.body)
  );

  if (evaluation) {
    app.post(
      '/api/eval/actors',
      {
        config: limit(30),
        schema: {
          ...publicRoute,
          tags: ['Evaluation'],
          body: actorBatch,
          response: { 200: batchResponse },
          summary: 'Seed test accounts around one pickup',
          description:
            'Returns riders [{id,token,capacity}], restaurants [{id,token}] and customers [{id,token}]. Test accounts expire after 24 hours.'
        }
      },
      async (req) => auth.seed(req.body)
    );
  }

  app.post(
    '/api/orders',
    {
      onRequest: auth.allow('customer'),
      schema: {
        tags: ['Orders'],
        summary: 'Place an order as a customer',
        headers: z.looseObject({ 'idempotency-key': identifier }),
        body: createInput,
        response: { 200: orderResponse, 201: orderResponse },
        description:
          'Use the same key to retrieve a previous order. A different payload for that key gives 409. Pickup is the registered restaurant location.'
      }
    },
    async (req, reply) => {
      const { order, created } = await placeOrder(
        store,
        req.user,
        req.headers['idempotency-key'],
        req.body
      );
      return reply.code(created ? 201 : 200).send(await view(store, order));
    }
  );

  app.get(
    '/api/orders/:id',
    {
      onRequest: auth.allow(...roles),
      schema: {
        tags: ['Orders'],
        params: idParams,
        summary: 'Read order, history and current ETA',
        response: { 200: orderResponse }
      }
    },
    async (req) => view(store, await getOrder(store, req.user, req.params.id))
  );

  app.post(
    '/api/orders/:id/status',
    {
      onRequest: auth.allow(...roles),
      schema: {
        tags: ['Orders'],
        params: idParams,
        summary: 'Advance order status or cancel before pickup',
        description:
          'Restaurant marks a paid order ACCEPTED, then READY. Assigned rider marks PICKED_UP, then DELIVERED. Customer, restaurant or admin may cancel before pickup.',
        body: z.object({ status: z.enum(states) }),
        response: { 200: orderResponse }
      }
    },
    async (req) => {
      const order = await changeStatus(store, req.user, req.params.id, req.body.status);
      live.notify(order._id);
      return view(store, order);
    }
  );

  app.get(
    '/api/orders/:id/track',
    {
      onRequest: auth.allow('customer', 'admin'),
      config: limit(60),
      schema: {
        tags: ['Orders'],
        params: idParams,
        summary: 'Open a customer SSE stream',
        produces: ['text/event-stream'],
        description:
          'Use fetch with a bearer token. First frame is a full order snapshot. Each data field contains JSON with status, rider_location and eta_seconds. Reconnect to refresh.'
      }
    },
    async (req, reply) => {
      const order = await getOrder(store, req.user, req.params.id);
      reply.hijack();
      reply.raw.setHeader('Access-Control-Allow-Origin', '*');
      live.subscribe(order._id, reply.raw);
    }
  );

  app.post(
    '/api/riders/:id/location',
    {
      onRequest: auth.allow('rider'),
      config: limit(180),
      schema: {
        tags: ['Riders'],
        params: idParams,
        body: coordinates,
        summary: 'Report a GPS fix every five seconds'
      }
    },
    async (req) => {
      check(req.user.id === req.params.id, 403, 'FORBIDDEN', 'Only send your own location.');
      const rider = await store.riders.findOneAndUpdate(
        { _id: req.user.id },
        {
          $set: { position: point(req.body) },
          $currentDate: { seenAt: true }
        },
        { returnDocument: 'after' }
      );
      check(rider, 404, 'RIDER_NOT_FOUND', 'Rider not found.');
      for (const slot of rider.slots) if (!slot.expiresAt) live.notify(slot.orderId);
      return { id: rider._id, online: true, ...req.body, last_ping: rider.seenAt };
    }
  );

  app.get(
    '/api/riders/:id',
    {
      onRequest: auth.allow('rider', 'admin'),
      schema: {
        tags: ['Riders'],
        params: idParams,
        summary: 'Check freshness, capacity and the current route'
      }
    },
    async (req) => {
      check(
        req.user.role === 'admin' || req.params.id === req.user.id,
        403,
        'FORBIDDEN',
        'Private rider data.'
      );
      const rider = await store.riders.findOne({ _id: req.params.id });
      check(rider, 404, 'RIDER_NOT_FOUND', 'Rider not found.');
      const now = new Date();
      const slots = activeSlots(rider, now);
      return {
        id: rider._id,
        online: isOnline(rider, now),
        location: location(rider.position),
        last_ping: rider.seenAt,
        capacity: rider.capacity,
        occupied: slots.length,
        routes: routesFor(rider),
        assignments: slots
          .filter((s) => !s.expiresAt)
          .map((s) => ({ order_id: s.orderId, route_id: s.routeId }))
      };
    }
  );

  app.get(
    '/api/riders/:id/offers',
    {
      onRequest: auth.allow('rider'),
      schema: {
        tags: ['Riders'],
        params: idParams,
        response: { 200: offerList },
        summary: 'List pending offers for this rider',
        description: 'Each entry includes offer_id, order_id, route_id, pickup, dropoff and expires_at.'
      }
    },
    async (req) => {
      check(req.user.id === req.params.id, 403, 'FORBIDDEN', 'Only list your own offers.');
      return getOffers(store, req.params.id);
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      onRequest: auth.allow('rider'),
      schema: {
        tags: ['Riders'],
        params: idParams.extend({ offerId: identifier }),
        summary: 'Accept a reserved slot within 30 seconds',
        response: { 200: orderResponse }
      }
    },
    async (req) => {
      check(req.user.id === req.params.id, 403, 'FORBIDDEN', 'Only accept your own offers.');
      const order = await accept(store, req.params.id, req.params.offerId);
      live.notify(order._id);
      return view(store, order);
    }
  );

  await app.register(async (scope) => {
    const payments = scope.withTypeProvider<ZodTypeProvider>();
    payments.removeContentTypeParser('application/json');
    // Re-serializing the parsed event could change whitespace and invalidate a genuine signature.
    payments.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, raw, done) => {
      req.signedBody = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      try {
        done(null, JSON.parse(raw.toString('utf8')));
      } catch {
        done(new ApiError(400, 'INVALID_REQUEST', 'Invalid JSON.'));
      }
    });
    payments.post(
      '/api/payments/webhook',
      {
        schema: {
          ...publicRoute,
          tags: ['Payments'],
          body: paymentEvent,
          summary: 'Record a signed payment once',
          description:
            'X-Signature is t=<unix seconds>,v1=<hex HMAC-SHA256 of timestamp + period + raw bytes>. Replayed payments return 409.',
          headers: z.looseObject({ 'x-signature': z.string().optional() })
        }
      },
      async (req) => {
        verifySignature(env.WEBHOOK_SECRET, req.headers['x-signature'], req.signedBody);
        const order = await settle(store, req.body);
        live.notify(order._id);
        return { received: true, order_id: order._id, paid: true };
      }
    );
  });

  app.post(
    '/api/support/ask',
    {
      onRequest: auth.allow('customer', 'admin'),
      config: limit(120),
      schema: {
        tags: ['Support'],
        summary: 'Ask about an order or its delay',
        response: { 200: supportResponse },
        body: z
          .object({
            order_id: identifier,
            question: z.string().trim().min(1).max(500).optional(),
            message: z.string().trim().min(1).max(500).optional()
          })
          .meta({
            example: { order_id: 'replace-with-order-id', question: 'Where is my order?' }
          })
      }
    },
    async (req) => {
      const question = req.body.question ?? req.body.message;
      check(question, 400, 'INVALID_REQUEST', 'A question is required.');
      return ask(store, req.user, req.body.order_id, question);
    }
  );

  app.get(
    '/api/admin/delays',
    {
      onRequest: auth.allow('admin'),
      config: limit(10),
      schema: { tags: ['Support'], summary: 'Review the oldest 100 open orders by delay reason' }
    },
    async () => {
      const orders = await store.orders
        .find({ status: { $in: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'] } })
        .sort({ updatedAt: 1 })
        .limit(100)
        .toArray();
      const reasons: Record<string, number> = {};
      const result = await Promise.all(
        orders.map(async (order) => {
          const reason = classifyDelay(order, await view(store, order));
          reasons[reason] = (reasons[reason] ?? 0) + 1;
          return { order_id: order._id, status: order.status, delay_reason: reason };
        })
      );
      return { reasons, orders: result };
    }
  );

  if (evaluation) {
    app.post('/api/demo/session', { config: limit(12), schema: { hide: true } }, async () =>
      auth.seed(
        {
          customers: 1,
          restaurants: 1,
          riders: 1,
          rider_capacity: 2,
          near: { lat: 12.97, lng: 77.598 }
        },
        'demo-' + randomUUID()
      )
    );
    app.post(
      '/api/demo/pay/:id',
      {
        onRequest: auth.allow('customer'),
        schema: { hide: true, params: idParams }
      },
      async (req) => {
        check(req.user.zone.startsWith('demo-'), 403, 'FORBIDDEN', 'Demo sessions only.');
        const order = await getOrder(store, req.user, req.params.id);
        const payload = JSON.stringify({
          id: randomUUID(),
          type: 'payment.succeeded',
          data: { order_id: order._id, amount: order.total }
        });
        const response = await app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          payload,
          headers: {
            'content-type': 'application/json',
            'x-signature': signature(env.WEBHOOK_SECRET, payload)
          }
        });
        check(response.statusCode === 200, 409, 'DEMO_PAYMENT_FAILED', 'Demo payment unsuccessful.');
        return response.json();
      }
    );
  }

  app.get('/dm-sans.woff2', { schema: { hide: true } }, async (_req, reply) => {
    const font = new URL(
      '../node_modules/@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2',
      import.meta.url
    );
    return reply.type('font/woff2').send(await readFile(font));
  });
  for (const [url, file, mime] of [
    ['/', 'index.html', 'text/html'],
    ['/app.js', 'app.js', 'text/javascript'],
    ['/style.css', 'style.css', 'text/css'],
    ['/map.svg', 'map.svg', 'image/svg+xml'],
    ['/tomato.svg', 'tomato.svg', 'image/svg+xml']
  ]) {
    app.get(url, { schema: { hide: true } }, async (_req, reply) =>
      reply
        .type(mime + '; charset=utf-8')
        .send(await readFile(new URL('../public/' + file, import.meta.url)))
    );
  }

  const stop =
    worker && startWorker(store, (error) => app.log.error({ error: String(error) }, 'Dispatch failed'));
  app.addHook('preClose', async () => {
    live.close();
    if (stop) await stop();
  });
  await app.ready();
  return app;
}
