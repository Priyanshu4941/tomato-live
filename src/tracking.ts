import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import type { Store } from './db.js';
import { isOnline, location, type Order, type Rider } from './model.js';
import { routesFor } from './routes.js';

export function snapshot(order: Order, rider?: Rider | null, now = new Date()) {
  const live = order.status === 'READY' || order.status === 'PICKED_UP';
  const online = live && rider && isOnline(rider, now);
  const pos = online ? location(rider.position) : null;
  let eta: number | null = order.status === 'DELIVERED' ? 0 : null;
  if (pos && rider) {
    const route = routesFor(rider).find((r) => r.route_id === order.assignment?.routeId);
    eta =
      route?.stops.find((s) => s.order_id === order._id && s.type === 'dropoff')?.eta_seconds ?? null;
  }
  return {
    id: order._id,
    order_id: order._id,
    status: order.status,
    total: order.total,
    paid: Boolean(order.payment),
    payment_status: order.payment ? 'PAID' : 'PENDING',
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.assignment?.riderId ?? null,
    route_id: order.assignment?.routeId ?? null,
    rider_online: live && order.assignment ? Boolean(online) : null,
    rider_location: pos,
    location: pos,
    last_ping: live ? (rider?.seenAt ?? null) : null,
    eta_seconds: eta,
    eta_minutes: eta === null ? null : Math.ceil(eta / 60),
    pickup: order.pickup,
    delivery_location: order.dropoff,
    created_at: order.createdAt,
    updated_at: order.updatedAt,
    items: order.items,
    history: order.history,
    dispatch: order.assignment
      ? {
          distance_m: order.assignment.distanceM,
          surge: order.assignment.surge
        }
      : null
  };
}

export async function view(store: Store, order: Order) {
  const rider =
    order.assignment && (order.status === 'READY' || order.status === 'PICKED_UP')
      ? await store.riders.findOne({ _id: order.assignment.riderId })
      : null;
  return snapshot(order, rider);
}

export function tracking(store: Store) {
  const updates = new EventEmitter().setMaxListeners(0);
  const streams = new Set<ServerResponse>();

  function subscribe(id: string, res: ServerResponse) {
    streams.add(res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 2000\n\n');
    let busy = false;
    let pending = false;
    let previous = '';
    let serial = 0;
    async function send() {
      if (busy) {
        pending = true;
        return;
      }
      busy = true;
      try {
        do {
          pending = false;
          const order = await store.orders.findOne({ _id: id });
          if (!order) {
            res.end();
            return;
          }
          const data = JSON.stringify(await view(store, order));
          if (data !== previous && !res.destroyed) {
            if (!res.write('id: ' + ++serial + '\ndata: ' + data + '\n\n')) {
              res.end();
              return;
            }
            previous = data;
          }
        } while (pending && !res.destroyed);
      } catch {
        res.end();
      } finally {
        busy = false;
      }
    }
    updates.on(id, send);
    // Reconcile after silent disconnects, missed notifications and writes on a second instance.
    const timer = setInterval(send, 5000);
    const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 15000);
    const end = setTimeout(() => res.end(), 30 * 60_000);
    res.on('close', () => {
      updates.off(id, send);
      streams.delete(res);
      clearInterval(timer);
      clearInterval(heartbeat);
      clearTimeout(end);
    });
    void send();
  }

  return {
    subscribe,
    notify: (id: string) => updates.emit(id),
    close: () => {
      for (const s of streams) s.end();
    }
  };
}
