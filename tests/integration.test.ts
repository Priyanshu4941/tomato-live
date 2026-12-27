import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { temporaryDatabase } from '../scripts/database.js';
import { Client, center, orderStream } from '../scripts/client.js';
import { buildApp } from '../src/app.js';
import { connect, type Store } from '../src/db.js';
import { dispatch } from '../src/dispatch.js';
import { signature } from '../src/payments.js';
import { classify } from '../src/support.js';

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let store: Store;
let app: Awaited<ReturnType<typeof buildApp>>;
let client: Client;
const door = { lat: 12.9801, lng: 77.602 };

before(async () => {
  db = await temporaryDatabase();
  store = await connect(db.settings.MONGODB_URI, 'test_dispatch');
  // Manual drains give the tests control of exact timeout and contention boundaries.
  app = await buildApp(store, db.settings, false);
  client = new Client(await app.listen({ host: '127.0.0.1', port: 0 }), db.settings.WEBHOOK_SECRET);
});

after(async () => {
  await app?.close();
  await store?.close();
  await db?.stop();
});

async function error(response: Response, status: number) {
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  assert.ok(data.error.code && data.error.message);
  return data.error.code;
}

async function drain(id: string, backlog = 1) {
  const job = await store.orders.findOne({ _id: id, dueAt: { $lte: new Date() } });
  if (job) await dispatch(store, job, backlog);
}

test('docs expose the contract, eval can be switched off and admin registration is blocked', async () => {
  const spec = await client.call('/docs/json');
  assert.ok(spec.paths['/api/riders/{id}/offers/{offerId}/accept'].post);
  assert.ok(spec.paths['/api/orders/{id}/track'].get);
  const disabled = await buildApp(store, { ...db.settings, ENABLE_EVAL: 'false' }, false);
  try {
    assert.equal(
      (await disabled.inject({ method: 'POST', url: '/api/eval/actors', payload: {} })).statusCode,
      404
    );
  } finally {
    await disabled.close();
  }
  await error(await client.request('/api/orders/private'), 401);
  await error(await client.request('/api/orders/private', { token: 'invalid', id: 'id' }), 401);
  const creds = { email: 'food@example.test', password: 'opaque-passphrase' };
  await error(
    await client.request('/api/auth/register', undefined, { ...creds, role: 'admin', location: center }),
    400
  );
  const user = await client.call('/api/auth/register', undefined, { ...creds, location: center });
  const login = await client.call('/api/auth/login', undefined, creds);
  assert.equal(login.id, user.id);
  await error(await client.request('/api/admin/delays', login), 403);
  const ops = await client.call('/api/auth/login', undefined, {
    email: db.settings.ADMIN_EMAIL,
    password: db.settings.ADMIN_PASSWORD
  });
  assert.ok((await client.call('/api/admin/delays', ops)).orders);
});

test('parallel retries create one order and reject mismatched requests, foreign users and skipped stages', async () => {
  const {
    customers: [a, b],
    restaurants: [k]
  } = await client.seed(0, 1, 2);
  const key = randomUUID();
  const copies = await Promise.all(Array.from({ length: 16 }, () => client.place(a, k, door, key)));
  const { id, total } = copies[0];
  assert.equal(new Set(copies.map((o) => o.id)).size, 1);
  assert.equal(total, 240);
  assert.equal(await store.orders.countDocuments({ customerId: a.id }), 1);
  await assert.rejects(client.place(a, k, center, key), /KEY_REUSED/);
  assert.notEqual((await client.place(b, k, door, key)).id, id);
  await error(await client.request('/api/orders', a, { restaurant_id: k.id, total: 1 }), 400);
  await error(await client.request('/api/orders/' + id, b), 403);
  await error(await client.request('/api/orders/' + id + '/track', b), 403);
  await assert.rejects(client.status(k, id, 'ACCEPTED'), /PAYMENT_REQUIRED/);
  await assert.rejects(client.status(k, id, 'READY'), /INVALID_TRANSITION/);
  await assert.rejects(client.status(a, id, 'ACCEPTED'), /FORBIDDEN/);
  await client.status(a, id, 'CANCELLED');
  await assert.rejects(client.payment(id, total), /NOT_PAYABLE/);
});

test('webhook authenticates original bytes, amount and clock, with global replay prevention', async () => {
  const {
    customers: [a],
    restaurants: [k]
  } = await client.seed(0);
  const order = await client.place(a, k, door);
  const event = {
    id: randomUUID(),
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total }
  };
  const body = JSON.stringify(event, null, 2);
  const signed = (header: string) =>
    client.request('/api/payments/webhook', undefined, body, { 'X-Signature': header });
  await error(await signed(signature(client.secret, JSON.stringify(event))), 401);
  await error(await signed(signature(client.secret, body, Math.floor(Date.now() / 1000) - 310)), 401);
  await error(await signed(signature('wrong', body)), 401);
  await assert.rejects(client.payment(order.id, 2), /AMOUNT_MISMATCH/);
  const results = await Promise.all([1, 2, 3].map(() => signed(signature(client.secret, body))));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
  const other = await client.place(a, k, door);
  await assert.rejects(client.payment(other.id, other.total, event.id), /EVENT_REPLAY/);
  assert.equal((await client.call('/api/orders/' + other.id, a)).paid, false);
});

test('expired nearest offer cannot win against the next rider, even before the queue wakes', async () => {
  const {
    riders: [first, next, offline],
    restaurants: [k],
    customers: [a]
  } = await client.seed(3);
  await client.ping(first, { ...center, lat: center.lat + 0.001 });
  await client.ping(next, { ...center, lat: center.lat + 0.003 });
  await error(await client.request('/api/riders/' + next.id + '/location', first, center), 403);
  await error(
    await client.request('/api/riders/' + first.id + '/location', first, { lat: 91, lng: 0 }),
    400
  );
  const past = new Date(Date.now() - 61_000);
  await store.riders.updateOne({ _id: offline.id }, { $set: { seenAt: past } });
  assert.equal((await client.call('/api/riders/' + offline.id, offline)).online, false);
  const order = await client.ready(a, k, door);
  assert.deepEqual(await client.offers(first), []);
  await drain(order.id);
  const [offer] = await client.offers(first);
  assert.equal(offer.order_id, order.id);
  await assert.rejects(client.accept(next, offer), /FORBIDDEN/);
  await store.orders.updateOne({ _id: order.id }, { $set: { 'offer.expiresAt': past, dueAt: past } });
  await store.riders.updateOne({ _id: first.id }, { $set: { 'slots.0.expiresAt': past } });
  await assert.rejects(client.accept(first, offer), /OFFER_EXPIRED/);
  await drain(order.id);
  const [replacement] = await client.offers(next);
  const results = await Promise.allSettled([
    client.accept(first, offer),
    client.accept(next, replacement)
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ['rejected', 'fulfilled']
  );
  await client.status(a, order.id, 'CANCELLED');
  assert.equal((await client.call('/api/riders/' + next.id, next)).occupied, 0);
});

test('concurrent workers and repeated accepts preserve two slots, one route and one winner per order', async () => {
  const near = { lat: 18.52, lng: 73.85 };
  const {
    customers: [a],
    restaurants: [k],
    riders: [r]
  } = await client.seed(1, 1, 1, near);
  const orders = await Promise.all(Array.from({ length: 6 }, () => client.ready(a, k, near)));
  for (let i = 0; i < 3; i++) {
    await Promise.all([...orders, ...orders].map((o) => drain(o.id)));
  }
  const offers = await client.offers(r);
  assert.equal(offers.length, 2);
  assert.equal(offers[0].route_id, offers[1].route_id);
  assert.notEqual(offers[0].order_id, offers[1].order_id);
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) => client.accept(r, offers[i % 2]))
  );
  assert.equal(results.filter((s) => s.status === 'fulfilled').length, 2);
  assert.equal(await store.orders.countDocuments({ 'assignment.riderId': r.id }), 2);
  const riderPlan = await client.call('/api/riders/' + r.id, r);
  assert.equal(riderPlan.routes.length, 1);
  assert.deepEqual(
    riderPlan.routes[0].stops.map((s: { type: string }) => s.type),
    ['pickup', 'pickup', 'dropoff', 'dropoff']
  );
  const id = offers[0].order_id;
  await client.status(r, id, 'PICKED_UP');
  await assert.rejects(client.status(a, id, 'CANCELLED'), /INVALID_TRANSITION/);
  await client.status(r, id, 'DELIVERED');
  await assert.rejects(client.status(r, id, 'DELIVERED'), /INVALID_TRANSITION/);
  assert.equal((await client.call('/api/riders/' + r.id, r)).occupied, 1);
});

test('backlog expands radius, cancellation races acceptance and releases the reservation', async () => {
  const near = { lat: 22, lng: 85 };
  const {
    riders: [r],
    restaurants: [k],
    customers: [a]
  } = await client.seed(1, 1, 1, near, 1);
  await client.ping(r, { lat: 22.035, lng: 85 });
  const order = await client.ready(a, k, near);
  await drain(order.id);
  assert.deepEqual(await client.offers(r), []);
  await store.orders.updateOne({ _id: order.id }, { $set: { dueAt: new Date() } });
  await drain(order.id, 15);
  const [offer] = await client.offers(r);
  assert.equal(offer.order_id, order.id);
  await Promise.allSettled([client.accept(r, offer), client.status(a, order.id, 'CANCELLED')]);
  assert.equal((await client.call('/api/orders/' + order.id, a)).status, 'CANCELLED');
  assert.equal((await client.call('/api/riders/' + r.id, r)).occupied, 0);
});

test('support returns verified data only and scopes tools to the owner', async () => {
  const {
    customers: [a, b],
    restaurants: [k]
  } = await client.seed(0, 1, 2);
  const order = await client.place(a, k, door);
  const request = { order_id: order.id, question: 'Why is it late?' };
  assert.equal(classify(request.question), 'delay');
  assert.equal(classify('Where is my order?'), 'tracking');
  const answer = await client.call('/api/support/ask', a, request);
  assert.equal(answer.status, 'PLACED');
  assert.equal(answer.delay_reason, 'AWAITING_PAYMENT');
  assert.equal(answer.eta_seconds, null);
  assert.doesNotMatch(answer.answer, /traffic|rain|delivered/i);
  await error(await client.request('/api/support/ask', b, request), 403);
  await error(await client.request('/api/support/ask', a, { ...request, order_id: 'missing' }), 404);
});

test('public demo goes through the signed payment handler and is isolated from the evaluation pool', async () => {
  const session = await client.call('/api/demo/session', undefined, {});
  const buyer = session.customers[0];
  const order = await client.place(buyer, session.restaurants[0], door);
  assert.ok((await client.call('/api/demo/pay/' + order.id, buyer, {})).paid);
  const {
    customers: [stranger]
  } = await client.seed(0);
  await error(await client.request('/api/demo/pay/' + order.id, stranger, {}), 403);
});

test('customer stream sends status, coordinates and a decreasing ETA, then stops sharing location', async () => {
  const pickup = { lat: 23.11, lng: 78.2 };
  const home = { lat: 23.12, lng: 78.2 };
  const {
    customers: [a],
    restaurants: [k],
    riders: [r]
  } = await client.seed(1, 1, 1, pickup);
  const order = await client.ready(a, k, home);
  await drain(order.id);
  await client.accept(r, (await client.offers(r))[0]);
  const stream = await client.request('/api/orders/' + order.id + '/track', a);
  assert.match(stream.headers.get('content-type') ?? '', /event-stream/);
  const { reader, snapshot } = orderStream(stream);
  try {
    assert.equal((await snapshot()).status, 'READY');
    await client.status(r, order.id, 'PICKED_UP');
    const first = await snapshot();
    assert.equal(first.status, 'PICKED_UP');
    await client.ping(r, { ...home, lat: 23.119 });
    const closer = await snapshot();
    assert.equal(closer.rider_location.lat, 23.119);
    assert.ok(closer.eta_seconds < first.eta_seconds);
    await client.status(r, order.id, 'DELIVERED');
    const final = await snapshot();
    assert.equal(final.status, 'DELIVERED');
    assert.equal(final.rider_location, null);
    assert.equal(final.eta_seconds, 0);
  } finally {
    await reader.cancel();
  }
});

test('excessive public fixture creation returns the shared 429 error shape', async () => {
  let status = 0;
  for (let i = 0; i < 31; i++) {
    const response = await client.request('/api/eval/actors', undefined, { near: center });
    status = response.status;
    if (status === 429) {
      await error(response, 429);
      break;
    }
  }
  assert.equal(status, 429);
});
