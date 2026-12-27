import { z } from 'zod';

export const roles = ['customer', 'restaurant', 'rider', 'admin'] as const;
export const states = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export const coordinates = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180)
});
export const identifier = z.string().trim().min(1).max(128);
export const idParams = z.object({ id: identifier });
export const money = z.number().positive().max(10_000_000).multipleOf(0.01);

export type Role = (typeof roles)[number];
export type Status = (typeof states)[number];
export type Location = z.infer<typeof coordinates>;
export type Point = { type: 'Point'; coordinates: [number, number] };
export type Principal = { id: string; role: Role; zone: string };
export type Actor = {
  _id: string;
  role: Role;
  zone: string;
  home: Location;
  email?: string;
  passwordHash?: string;
  expiresAt?: Date;
};

export type Slot = {
  orderId: string;
  offerId: string;
  routeId: string;
  pickup: Location;
  dropoff: Location;
  expiresAt: Date | null; // Accepted slots stay occupied until delivery or cancellation.
  pickedUp: boolean;
};

export type Rider = {
  _id: string;
  zone: string;
  position: Point;
  seenAt: Date;
  capacity: number;
  slots: Slot[];
  version: number;
  expiresAt?: Date;
};

export type Offer = {
  id: string;
  riderId: string;
  expiresAt: Date;
  routeId: string;
  distanceM: number;
  surge: boolean;
};

export type Order = {
  _id: string;
  zone: string;
  customerId: string;
  restaurantId: string;
  key: string;
  fingerprint: string;
  items: { name: string; qty: number; price?: number }[];
  total: number;
  pickup: Location;
  dropoff: Location;
  status: Status;
  createdAt: Date;
  updatedAt: Date;
  history: { status: Status; at: Date }[];
  payment?: { eventId: string; at: Date };
  dueAt?: Date;
  tried: string[];
  offer?: Offer;
  assignment?: Offer;
  expiresAt?: Date;
};

export const ONLINE_MS = 60_000;
export const OFFER_MS = 30_000;

export function point({ lat, lng }: Location): Point {
  return { type: 'Point', coordinates: [lng, lat] };
}

export function location({ coordinates: [lng, lat] }: Point): Location {
  return { lat, lng };
}

export function distance(a: Location, b: Location) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export function check(
  condition: unknown,
  status: number,
  code: string,
  message: string
): asserts condition {
  if (!condition) throw new ApiError(status, code, message);
}

export function activeSlots(rider: Rider, now: Date) {
  return rider.slots.filter((slot) => !slot.expiresAt || slot.expiresAt > now);
}

export function isOnline(rider: Rider, now: Date) {
  return now.getTime() - rider.seenAt.getTime() < ONLINE_MS;
}
