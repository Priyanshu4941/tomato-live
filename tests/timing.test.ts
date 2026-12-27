import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { temporaryDatabase } from '../scripts/database.js';
import { Client, center } from '../scripts/client.js';
import { connect } from '../src/db.js';
import { buildApp } from '../src/app.js';

test(
  'worker recovers queued work, rotates after 30s, and drops stale locations at 60s',
  { timeout: 100_000 },
  async (t) => {
    const database = await temporaryDatabase();
    const env = database.settings;
    const store = await connect(env.MONGODB_URI, 'deadlines');
    let app = await buildApp(store, env, false);
    t.after(async () => {
      await app.close();
      await store.close();
      await database.stop();
    });
    const client = new Client(await app.listen({ port: 0, host: '127.0.0.1' }), env.WEBHOOK_SECRET);
    const {
      customers: [buyer],
      restaurants: [kitchen],
      riders: [near, far]
    } = await client.seed(2);
    await client.ping(near, center);
    await client.ping(far, { lat: center.lat + 0.002, lng: center.lng });
    const order = await client.ready(buyer, kitchen, center);
    await app.close();
    app = await buildApp(store, env);
    const restarted = new Client(await app.listen({ port: 0, host: '127.0.0.1' }), env.WEBHOOK_SECRET);
    const first = await restarted.waitOffer(near, order.id);
    const begin = Date.now();
    await sleep(28_000);
    assert.equal((await restarted.offers(near))[0].offer_id, first.offer_id);
    const next = await restarted.waitOffer(far, order.id, 6000);
    t.diagnostic('Replacement after ' + (Date.now() - begin) + ' ms');
    await assert.rejects(restarted.accept(near, first), /OFFER_CLOSED|OFFER_EXPIRED/);
    await restarted.accept(far, next);
    const live = await restarted.call('/api/orders/' + order.id, buyer);
    assert.equal(live.rider_online, true);
    await sleep(Math.max(0, Date.parse(live.last_ping) + 60_100 - Date.now()));
    const stale = await restarted.call('/api/orders/' + order.id, buyer);
    assert.equal(stale.rider_online, false);
    assert.equal(stale.rider_location, null);
    assert.equal(stale.eta_seconds, null);
    const support = await restarted.call('/api/support/ask', buyer, {
      order_id: order.id,
      question: 'Why is it late?'
    });
    assert.equal(support.delay_reason, 'RIDER_OFFLINE');
    await restarted.ping(far, center);
    assert.equal((await restarted.call('/api/orders/' + order.id, buyer)).rider_online, true);
  }
);
