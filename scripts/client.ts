import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Location } from '../src/model.js';
import { signature } from '../src/payments.js';

export type Account = { id: string; token: string; capacity?: number };
export type Actors = { riders: Account[]; restaurants: Account[]; customers: Account[] };
export type Pending = { offer_id: string; order_id: string; route_id: string };
export const center = { lat: 12.9716, lng: 77.5946 };

export function orderStream(stream: Response) {
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function snapshot() {
    for (;;) {
      const boundary = buffer.indexOf('\n\n');
      if (boundary < 0) {
        const result = await reader.read();
        if (result.done) throw new Error('Order stream closed unexpectedly');
        buffer += result.value;
      } else {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame.split('\n').find((line) => line.startsWith('data:'));
        if (data) return JSON.parse(data.slice(5));
      }
    }
  }
  return { reader, snapshot };
}

export class Client {
  constructor(
    readonly base: string,
    readonly secret: string
  ) {}

  async request(path: string, user?: Account, body?: unknown, headers: Record<string, string> = {}) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    return fetch(this.base + path, {
      method: body === undefined ? 'GET' : 'POST',
      body: payload,
      signal: AbortSignal.timeout(30_000),
      headers: {
        ...(user && { authorization: 'Bearer ' + user.token }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...headers
      }
    });
  }

  async call(path: string, user?: Account, body?: unknown, headers?: Record<string, string>) {
    const response = await this.request(path, user, body, headers);
    const data = await response.json();
    if (!response.ok)
      throw new Error(path + ' returned ' + response.status + ' ' + JSON.stringify(data));
    return data;
  }

  seed(riders = 1, restaurants = 1, customers = 1, near = center, rider_capacity = 2): Promise<Actors> {
    return this.call('/api/eval/actors', undefined, {
      riders,
      restaurants,
      customers,
      near,
      rider_capacity
    });
  }

  ping(rider: Account, point: Location) {
    return this.call('/api/riders/' + rider.id + '/location', rider, point);
  }

  place(customer: Account, restaurant: Account, dropoff: Location, key: string = randomUUID()) {
    return this.call(
      '/api/orders',
      customer,
      {
        restaurant_id: restaurant.id,
        delivery_location: dropoff,
        items: [{ name: 'Masala dosa', qty: 2, price: 120 }]
      },
      { 'Idempotency-Key': key }
    );
  }

  payment(id: string, amount: number, eventId: string = randomUUID()) {
    const body = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: id, amount }
    });
    return this.call('/api/payments/webhook', undefined, body, {
      'x-signature': signature(this.secret, body)
    });
  }

  status(user: Account, id: string, status: string) {
    return this.call('/api/orders/' + id + '/status', user, { status });
  }

  async ready(customer: Account, restaurant: Account, dropoff: Location) {
    const order = await this.place(customer, restaurant, dropoff);
    await this.payment(order.id, order.total);
    await this.status(restaurant, order.id, 'ACCEPTED');
    return this.status(restaurant, order.id, 'READY');
  }

  async offers(rider: Account): Promise<Pending[]> {
    return (await this.call('/api/riders/' + rider.id + '/offers', rider)).offers;
  }

  async waitOffer(rider: Account, id: string, timeout = 12_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const offer = (await this.offers(rider)).find((o) => o.order_id === id);
      if (offer) return offer;
      await sleep(150);
    }
    throw new Error('No offer received for order ' + id);
  }

  accept(rider: Account, offer: Pending) {
    return this.call('/api/riders/' + rider.id + '/offers/' + offer.offer_id + '/accept', rider, {});
  }
}

export function configuredClient() {
  const base = (process.env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
  const local = ['127.0.0.1', 'localhost'].includes(new URL(base).hostname);
  const key =
    process.env.WEBHOOK_SECRET ||
    (local ? process.env.LOCAL_WEBHOOK_SECRET || 'local-simulator-only' : '');
  if (!key) throw new Error('Set WEBHOOK_SECRET for the target evaluation service.');
  return new Client(base, key);
}
