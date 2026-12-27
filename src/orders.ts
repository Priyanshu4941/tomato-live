import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  check,
  coordinates,
  identifier,
  money,
  type Order,
  type Principal,
  type Status
} from './model.js';
import { duplicate, type Store } from './db.js';

const item = z.object({
  name: identifier.optional(),
  item_id: identifier.optional(),
  sku: identifier.optional(),
  qty: z.number().int().positive().max(1000).optional(),
  quantity: z.number().int().positive().max(1000).optional(),
  price: money.optional(),
  unit_price: money.optional()
});

export const createInput = z
  .object({
    restaurant_id: identifier,
    items: z.array(item).min(1).max(100).optional(),
    total: money.optional(),
    delivery_location: coordinates.optional(),
    dropoff_location: coordinates.optional(),
    dropoff: coordinates.optional(),
    delivery: coordinates.optional(),
    delivery_lat: z.number().min(-90).max(90).optional(),
    delivery_lng: z.number().min(-180).max(180).optional()
  })
  .meta({
    example: {
      restaurant_id: 'replace-with-restaurant-id',
      items: [{ name: 'Paneer roll', qty: 2, price: 145 }],
      delivery_location: { lat: 12.976, lng: 77.602 }
    }
  });

export async function placeOrder(
  store: Store,
  user: Principal,
  key: string,
  input: z.infer<typeof createInput>
) {
  const items = (input.items ?? []).map((i) => ({
    name: i.name ?? i.item_id ?? i.sku ?? 'Meal',
    qty: i.qty ?? i.quantity ?? 1,
    price: i.price ?? i.unit_price
  }));
  const priced = items.length > 0 && items.every((i) => i.price !== undefined);
  const cents = items.reduce((sum, i) => sum + Math.round((i.price ?? 0) * 100) * i.qty, 0);
  const total = priced ? cents / 100 : input.total;
  check(
    total && total <= 10_000_000,
    400,
    'INVALID_TOTAL',
    'Supply item prices or a positive order total.'
  );
  check(
    input.total === undefined || input.total === total,
    400,
    'TOTAL_MISMATCH',
    'Item prices do not match total.'
  );
  check(
    (input.delivery_lat === undefined) === (input.delivery_lng === undefined),
    400,
    'INVALID_LOCATION',
    'Supply both delivery coordinates.'
  );
  const restaurantId = input.restaurant_id;
  const address =
    input.delivery_location ??
    input.dropoff_location ??
    input.dropoff ??
    input.delivery ??
    (input.delivery_lat !== undefined
      ? { lat: input.delivery_lat, lng: input.delivery_lng! }
      : undefined);
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ restaurantId, items, total, address }))
    .digest('hex');
  const restaurant = await store.actors.findOne({
    _id: restaurantId,
    role: 'restaurant',
    zone: user.zone
  });
  check(restaurant, 404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found.');
  const dropoff = address ?? (await store.actors.findOne({ _id: user.id }))?.home;
  check(dropoff, 400, 'INVALID_LOCATION', 'Delivery location is required.');
  const now = new Date();
  const order: Order = {
    _id: randomUUID(),
    customerId: user.id,
    restaurantId,
    key,
    fingerprint,
    zone: user.zone,
    items,
    total,
    pickup: restaurant.home,
    dropoff,
    status: 'PLACED',
    createdAt: now,
    updatedAt: now,
    history: [{ status: 'PLACED', at: now }],
    tried: [],
    ...(restaurant.expiresAt && { expiresAt: restaurant.expiresAt })
  };

  try {
    await store.orders.insertOne(order);
    return { order, created: true };
  } catch (error) {
    if (!duplicate(error)) throw error;
    const existing = await store.orders.findOne({ customerId: user.id, key });
    check(
      existing?.fingerprint === fingerprint,
      409,
      'KEY_REUSED',
      'This key belongs to a different request.'
    );
    return { order: existing, created: false };
  }
}

export async function getOrder(store: Store, user: Principal, id: string) {
  const order = await store.orders.findOne({ _id: id });
  check(order, 404, 'ORDER_NOT_FOUND', 'Order not found.');
  check(
    user.role === 'admin' ||
      [order.customerId, order.restaurantId, order.assignment?.riderId].includes(user.id),
    403,
    'FORBIDDEN',
    'This order belongs to another account.'
  );
  return order;
}

const next: Partial<Record<Status, Status>> = {
  PLACED: 'ACCEPTED',
  ACCEPTED: 'READY',
  READY: 'PICKED_UP',
  PICKED_UP: 'DELIVERED'
};

function authorizeTransition(user: Principal, order: Order, status: Status) {
  const cancelling = status === 'CANCELLED';
  const kitchen = status === 'ACCEPTED' || status === 'READY';
  const allowed = cancelling
    ? user.id === order.customerId || user.id === order.restaurantId
    : kitchen
      ? user.id === order.restaurantId
      : user.id === order.assignment?.riderId;
  check(
    allowed || user.role === 'admin',
    403,
    'FORBIDDEN',
    'Only the responsible actor may update this status.'
  );
  const legal = cancelling
    ? ['PLACED', 'ACCEPTED', 'READY'].includes(order.status)
    : next[order.status] === status;
  check(legal, 409, 'INVALID_TRANSITION', 'Cannot change ' + order.status + ' to ' + status + '.');
  if (status === 'ACCEPTED') check(order.payment, 409, 'PAYMENT_REQUIRED', 'Payment has not succeeded.');
  if (status === 'PICKED_UP')
    check(order.assignment, 409, 'NO_RIDER', 'A rider must accept the offer first.');
}

export async function changeStatus(store: Store, user: Principal, id: string, status: Status) {
  return store.transaction(async (session) => {
    const order = await store.orders.findOne({ _id: id }, { session });
    check(order, 404, 'ORDER_NOT_FOUND', 'Order not found.');
    authorizeTransition(user, order, status);
    const now = new Date();
    const riderId = order.assignment?.riderId ?? order.offer?.riderId;
    if (riderId && (status === 'CANCELLED' || status === 'DELIVERED')) {
      await store.riders.updateOne(
        { _id: riderId },
        {
          $pull: { slots: { orderId: id } },
          $inc: { version: 1 }
        },
        { session }
      );
    } else if (riderId && status === 'PICKED_UP') {
      const moved = await store.riders.updateOne(
        { _id: riderId, 'slots.orderId': id },
        {
          $set: { 'slots.$.pickedUp': true },
          $inc: { version: 1 }
        },
        { session }
      );
      check(moved.matchedCount, 409, 'NO_SLOT', 'No active rider slot.');
    }
    // Recording READY and its deadline together keeps a restart from losing the dispatch job.
    const updated = await store.orders.findOneAndUpdate(
      { _id: id, status: order.status },
      {
        $set: { status, updatedAt: now, ...(status === 'READY' && { dueAt: now }) },
        $push: { history: { status, at: now } },
        ...(status === 'CANCELLED' && { $unset: { dueAt: '', offer: '' } as const })
      },
      { session, returnDocument: 'after' }
    );
    check(updated, 409, 'ORDER_CHANGED', 'Refresh the order.');
    return updated;
  });
}
