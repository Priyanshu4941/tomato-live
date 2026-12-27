import { randomUUID } from 'node:crypto';
import type { Store } from './db.js';
import {
  activeSlots,
  check,
  distance,
  isOnline,
  location,
  OFFER_MS,
  ONLINE_MS,
  point,
  type Order,
  type Slot
} from './model.js';

const radius = 3000;
const surgeRadius = 5000;

function sharedRoute(slots: Slot[], order: Order) {
  const match = slots.find(
    (slot) =>
      !slot.pickedUp &&
      slots.filter((s) => s.routeId === slot.routeId).length === 1 &&
      distance(slot.pickup, order.pickup) <= 400 &&
      distance(slot.dropoff, order.dropoff) <= 900
  );
  return match?.routeId ?? randomUUID();
}

// The closest rider can fill up between this query and the write. Check the slot version at commit.
async function nearest(store: Store, order: Order, now: Date, surge: boolean) {
  const cursor = store.riders
    .find({
      zone: order.zone,
      seenAt: { $gt: new Date(+now - ONLINE_MS) },
      position: {
        $near: { $geometry: point(order.pickup), $maxDistance: surge ? surgeRadius : radius }
      },
      _id: { $nin: order.tried },
      $expr: {
        $lt: [
          {
            $size: {
              $filter: {
                input: '$slots',
                as: 's',
                cond: { $or: [{ $eq: ['$$s.expiresAt', null] }, { $gt: ['$$s.expiresAt', now] }] }
              }
            }
          },
          '$capacity'
        ]
      }
    })
    .limit(1);
  return cursor.next();
}

class ReservationChanged extends Error {}

export async function dispatch(store: Store, order: Order, backlog: number) {
  const now = new Date();
  const surge = backlog >= 10 || +now - +order.updatedAt >= 15_000;
  const candidate = await nearest(store, order, now, surge);
  const queued = { _id: order._id, dueAt: order.dueAt, status: 'READY' as const };
  if (!candidate) {
    // Give everyone in range a turn before beginning another round.
    await store.orders.updateOne(queued, {
      $set: { dueAt: new Date(+now + 2000), tried: [] },
      $unset: { offer: '' }
    });
    return;
  }

  try {
    await store.transaction(async (session) => {
      const start = new Date();
      const slots = activeSlots(candidate, start);
      if (slots.length >= candidate.capacity || !isOnline(candidate, start))
        throw new ReservationChanged();
      const expiresAt = new Date(+start + OFFER_MS);
      const offer = {
        id: randomUUID(),
        riderId: candidate._id,
        expiresAt,
        routeId: sharedRoute(slots, order),
        distanceM: Math.round(distance(location(candidate.position), order.pickup)),
        surge
      };
      const claimed = await store.orders.updateOne(
        queued,
        {
          $set: { offer, dueAt: expiresAt },
          $push: { tried: candidate._id }
        },
        { session }
      );
      if (!claimed.matchedCount) return;
      slots.push({
        orderId: order._id,
        offerId: offer.id,
        routeId: offer.routeId,
        expiresAt,
        pickedUp: false,
        pickup: order.pickup,
        dropoff: order.dropoff
      });
      // A new ping can also change which rider is closest.
      const reserved = await store.riders.updateOne(
        {
          _id: candidate._id,
          version: candidate.version,
          seenAt: candidate.seenAt
        },
        { $set: { slots }, $inc: { version: 1 } },
        { session }
      );
      if (!reserved.matchedCount) throw new ReservationChanged();
    });
  } catch (error) {
    if (!(error instanceof ReservationChanged)) throw error;
    // The whole transaction rolled back. The original dueAt is still on the queue.
  }
}

export async function accept(store: Store, riderId: string, offerId: string) {
  return store.transaction(async (session) => {
    const now = new Date();
    const order = await store.orders.findOne({ 'offer.id': offerId }, { session });
    check(order?.offer, 409, 'OFFER_CLOSED', 'Offer expired, cancelled or already accepted.');
    const offer = order.offer;
    check(offer.riderId === riderId, 403, 'FORBIDDEN', 'Offer belongs to another rider.');
    check(offer.expiresAt > now, 409, 'OFFER_EXPIRED', 'Offer has expired.');
    const rider = await store.riders.updateOne(
      {
        _id: riderId,
        seenAt: { $gt: new Date(+now - ONLINE_MS) },
        slots: { $elemMatch: { offerId, expiresAt: { $gt: now } } }
      },
      { $set: { 'slots.$.expiresAt': null }, $inc: { version: 1 } },
      { session }
    );
    check(rider.matchedCount, 409, 'RIDER_UNAVAILABLE', 'Send a fresh location and check your offers.');

    // Check the deadline again at the write, even when the expiry worker is behind.
    const assigned = await store.orders.findOneAndUpdate(
      {
        _id: order._id,
        status: 'READY',
        'offer.id': offerId,
        'offer.expiresAt': { $gt: new Date() },
        assignment: { $exists: false }
      },
      {
        $set: { assignment: offer, updatedAt: new Date() },
        $unset: { dueAt: '', offer: '' }
      },
      { session, returnDocument: 'after' }
    );
    check(assigned, 409, 'OFFER_CLOSED', 'Offer is no longer available.');
    return assigned;
  });
}

export async function getOffers(store: Store, id: string) {
  const now = new Date();
  const rider = await store.riders.findOne({ _id: id });
  check(rider, 404, 'RIDER_NOT_FOUND', 'Rider not found.');
  if (!isOnline(rider, now)) return { offers: [] };
  return {
    offers: activeSlots(rider, now)
      .filter((slot) => slot.expiresAt)
      .map((slot) => ({
        offer_id: slot.offerId,
        order_id: slot.orderId,
        expires_at: slot.expiresAt,
        route_id: slot.routeId,
        pickup: slot.pickup,
        dropoff: slot.dropoff
      }))
  };
}

export function startWorker(store: Store, onError: (error: unknown) => void) {
  let stopped = false;
  let running: Promise<void> | undefined;
  let timer: NodeJS.Timeout;
  async function drain() {
    const jobs = await store.orders
      .find({ dueAt: { $lte: new Date() }, status: 'READY' })
      .sort({ dueAt: 1 })
      .limit(32)
      .toArray();
    // Let each search see the slots reserved by the preceding job.
    for (const order of jobs) {
      if (stopped) break;
      try {
        const nearby = jobs.filter(
          (job) => job.zone === order.zone && distance(job.pickup, order.pickup) <= radius
        );
        await dispatch(store, order, nearby.length);
      } catch (error) {
        onError(error);
        await store.orders.updateOne(
          { _id: order._id, dueAt: order.dueAt },
          { $set: { dueAt: new Date(Date.now() + 2000) } }
        );
      }
    }
    return jobs.length === 32 ? 0 : 300;
  }

  function schedule(delay: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      running = drain().then(schedule, (error) => {
        onError(error);
        schedule(1500);
      });
    }, delay);
  }
  schedule(0);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
