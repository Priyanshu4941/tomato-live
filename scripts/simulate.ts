import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { configuredClient, type Account, type Pending } from './client.js';

const client = configuredClient();
const count = Number(process.env.ORDERS || 200);
const ridersCount = 100;
const startedAt = Date.now();
assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 500);
const near = { lat: Number(process.env.SIM_LAT || 12.9716), lng: 77.5946 };
const { riders, restaurants, customers } = await client.seed(ridersCount, 5, count, near, 2);
const winners = new Map<string, string>();
const delivered = new Set<string>();
const batches = new Map<string, number>();
const active = new Map<string, number>();
const observations: { order: string; load: number; capacity: number }[] = [];
const created = new Set<string>();
const tasks = new Set<Promise<void>>();
const pending = new Set<string>();
let failure: unknown;
let peak = 0;
let pings = 0;
let stop = false;

async function pool<T>(items: T[], concurrency: number, fn: (item: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < items.length && !failure) {
        const index = next++;
        await fn(items[index], index);
      }
    })
  );
}

async function move() {
  await pool(riders, 12, async (rider, i) => {
    const angle = i * 2.4 + (Date.now() - startedAt) / 60_000;
    const offset = 0.0002 + (i % 25) * 0.00013;
    await client.ping(rider, {
      lat: near.lat + Math.cos(angle) * offset,
      lng: near.lng + Math.sin(angle) * offset
    });
    pings++;
  });
}

async function trip(rider: Account, offer: Pending) {
  const result = await client.accept(rider, offer);
  assert.equal(result.rider_id, rider.id);
  assert.equal(result.id, offer.order_id);
  assert.ok(!winners.has(result.id), 'Duplicate assignment for ' + result.id);
  winners.set(result.id, rider.id);
  const load = (active.get(rider.id) ?? 0) + 1;
  observations.push({ order: result.id, load, capacity: rider.capacity! });
  active.set(rider.id, load);
  peak = Math.max(peak, load);
  assert.ok(load <= rider.capacity!, 'Capacity exceeded for ' + rider.id);
  batches.set(result.route_id, (batches.get(result.route_id) ?? 0) + 1);
  await sleep(1200);
  await client.status(rider, result.id, 'PICKED_UP');
  await sleep(4800);
  const receipt = await client.status(rider, result.id, 'DELIVERED');
  assert.equal(receipt.rider_id, rider.id);
  active.set(rider.id, active.get(rider.id)! - 1);
  delivered.add(result.id);
}

await move();
const movement = (async () => {
  while (!stop) {
    await sleep(5000);
    if (!stop) await move();
  }
})().catch((error) => {
  failure = error;
});

const creation = pool(customers, 10, async (buyer, i) => {
  const order = await client.ready(buyer, restaurants[i % restaurants.length], {
    lat: near.lat + 0.007 + (i % 5) * 0.001,
    lng: near.lng + 0.004
  });
  created.add(order.id);
}).catch((error) => {
  failure = error;
});

try {
  while (delivered.size < count) {
    if (failure) throw failure;
    if (Date.now() - startedAt > 120_000) throw new Error('Two-minute budget exceeded.');
    await pool(riders, 10, async (rider) => {
      for (const offer of await client.offers(rider)) {
        if (pending.has(offer.offer_id)) continue;
        pending.add(offer.offer_id);
        if (winners.has(offer.order_id)) throw new Error('An assigned order was offered again.');
        const task = trip(rider, offer)
          .catch((error) => {
            failure = error;
          })
          .finally(() => tasks.delete(task));
        tasks.add(task);
      }
    });
    console.log(
      'Ready ' + created.size + ' | assigned ' + winners.size + ' | delivered ' + delivered.size
    );
    await sleep(1000);
  }
  await creation;
  assert.equal(created.size, count);
  for (const id of created) assert.ok(delivered.has(id), 'Missing delivery for ' + id);
  assert.ok([...active.values()].every((v) => v === 0));
  console.log(
    JSON.stringify({
      orders: created.size,
      riders: riders.length,
      location_pings: pings,
      delivered: delivered.size,
      peak_rider_load: peak,
      two_order_routes: [...batches.values()].filter((n) => n === 2).length,
      duplicate_assignments: observations.length - new Set(observations.map((o) => o.order)).size,
      capacity_violations: observations.filter((o) => o.load > o.capacity).length,
      elapsed_seconds: (Date.now() - startedAt) / 1000
    })
  );
} finally {
  stop = true;
  await Promise.all([movement, creation, ...tasks]);
}
