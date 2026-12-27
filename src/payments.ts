import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ApiError, check, identifier, money } from './model.js';
import { duplicate, type Store } from './db.js';

export const paymentEvent = z.object({
  id: identifier,
  type: z.literal('payment.succeeded'),
  data: z.object({ order_id: identifier, amount: money })
});

export function signature(secret: string, body: Buffer | string, time = Math.floor(Date.now() / 1000)) {
  const mac = createHmac('sha256', secret)
    .update(time + '.')
    .update(body)
    .digest('hex');
  return 't=' + time + ',v1=' + mac;
}

export function verifySignature(secret: string, header: string | undefined, raw?: Buffer) {
  const parts = header?.match(/^t=(\d{10}),\s*v1=([0-9a-fA-F]{64})$/);
  check(parts && raw, 401, 'INVALID_SIGNATURE', 'Missing or malformed payment signature.');
  const time = Number(parts[1]);
  check(
    Math.abs(Math.floor(Date.now() / 1000) - time) <= 300,
    401,
    'STALE_SIGNATURE',
    'Signature timestamp outside the five minute window.'
  );
  const expected = createHmac('sha256', secret)
    .update(time + '.')
    .update(raw)
    .digest();
  check(
    timingSafeEqual(expected, Buffer.from(parts[2], 'hex')),
    401,
    'INVALID_SIGNATURE',
    'Invalid signature.'
  );
}

export async function settle(store: Store, event: z.infer<typeof paymentEvent>) {
  try {
    const result = await store.orders.findOneAndUpdate(
      {
        _id: event.data.order_id,
        status: 'PLACED',
        total: event.data.amount,
        payment: { $exists: false }
      },
      { $set: { payment: { eventId: event.id, at: new Date() } } },
      { returnDocument: 'after' }
    );
    if (result) return result;
  } catch (error) {
    if (!duplicate(error)) throw error;
    throw new ApiError(409, 'EVENT_REPLAY', 'Payment event already used.');
  }
  const order = await store.orders.findOne({ _id: event.data.order_id });
  check(order, 404, 'ORDER_NOT_FOUND', 'Order not found.');
  check(!order.payment, 409, 'EVENT_REPLAY', 'Payment already recorded.');
  check(
    order.total === event.data.amount,
    400,
    'AMOUNT_MISMATCH',
    'Amount must match the full order total.'
  );
  throw new ApiError(409, 'NOT_PAYABLE', 'Order is no longer payable.');
}
