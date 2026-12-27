import assert from 'node:assert/strict';
import { configuredClient, orderStream } from './client.js';

const client = configuredClient();
const near = { lat: 19.0759, lng: 72.8776 };
const home = { lat: 19.088, lng: 72.885 };
const health = await fetch(client.base + '/health', { signal: AbortSignal.timeout(90_000) });
assert.ok(health.ok && (await health.json()).evaluation, 'Enable evaluation on the target service');
assert.ok((await client.call('/openapi.json')).paths['/api/orders/{id}/track']);
const {
  customers: [buyer],
  restaurants: [kitchen],
  riders: [rider]
} = await client.seed(1, 1, 1, near);
await client.ping(rider, near);
const order = await client.ready(buyer, kitchen, home);
const offer = await client.waitOffer(rider, order.id);
const assigned = await client.accept(rider, offer);
assert.equal(assigned.rider_id, rider.id);
await client.status(rider, order.id, 'PICKED_UP');
const stream = await client.request('/api/orders/' + order.id + '/track', buyer);
assert.match(stream.headers.get('content-type') ?? '', /event-stream/);
const { reader, snapshot: nextEvent } = orderStream(stream);
try {
  const before = await nextEvent();
  assert.equal(before.status, 'PICKED_UP');
  await client.ping(rider, { lat: 19.085, lng: 72.884 });
  const after = await nextEvent();
  assert.ok(after.eta_seconds < before.eta_seconds);
  const answer = await client.call('/api/support/ask', buyer, {
    order_id: order.id,
    question: 'Where is my order?'
  });
  assert.equal(answer.status, 'PICKED_UP');
  await client.status(rider, order.id, 'DELIVERED');
  assert.equal((await nextEvent()).status, 'DELIVERED');
  console.log('PASS — docs, payment, dispatch, SSE, ETA, support and delivery for ' + order.id);
} finally {
  await reader.cancel();
}
