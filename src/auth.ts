import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { SignJWT, jwtVerify } from 'jose';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from './config.js';
import { duplicate, type Store } from './db.js';
import {
  ApiError,
  check,
  coordinates,
  point,
  roles,
  type Actor,
  type Principal,
  type Rider,
  type Role
} from './model.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: Principal;
    signedBody?: Buffer;
  }
}

const derive = promisify(scrypt);
const issuer = 'tomato-live';
export const credentials = z.object({
  email: z.email().max(254).toLowerCase(),
  password: z.string().min(10).max(128)
});
export const registration = credentials
  .extend({
    role: z.enum(['customer', 'restaurant', 'rider']).default('customer'),
    location: coordinates,
    capacity: z.number().int().min(1).max(10).default(2)
  })
  .strict();
const count = z.number().int().min(0).max(500).default(0);
export const actorBatch = z.object({
  riders: count,
  restaurants: count,
  customers: count,
  near: coordinates,
  rider_capacity: z.number().int().min(1).max(10).default(2)
});

function makeRider(actor: Actor, capacity: number, seenAt: Date): Rider {
  return {
    _id: actor._id,
    zone: actor.zone,
    capacity,
    position: point(actor.home),
    seenAt,
    slots: [],
    version: 0,
    ...(actor.expiresAt && { expiresAt: actor.expiresAt })
  };
}

export function authentication(store: Store, env: Config) {
  const key = new TextEncoder().encode(env.JWT_SECRET);
  const adminEmail = env.ADMIN_EMAIL?.toLowerCase();

  async function issue({ _id: id, role, zone }: Actor) {
    const token = await new SignJWT({ role, zone })
      .setSubject(id)
      .setIssuer(issuer)
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('12h')
      .sign(key);
    return { id, role, token };
  }

  function allow(...allowed: Role[]) {
    return async (req: FastifyRequest) => {
      const bearer = req.headers.authorization?.match(/^Bearer (\S+)$/i);
      check(bearer, 401, 'UNAUTHORIZED', 'Supply a bearer token.');
      try {
        const { payload } = await jwtVerify(bearer[1], key, {
          issuer,
          algorithms: ['HS256'],
          requiredClaims: ['exp', 'sub']
        });
        req.user = {
          id: z.string().parse(payload.sub),
          role: z.enum(roles).parse(payload.role),
          zone: z.string().parse(payload.zone)
        };
      } catch {
        throw new ApiError(401, 'UNAUTHORIZED', 'Token is invalid or expired.');
      }
      check(allowed.includes(req.user.role), 403, 'FORBIDDEN', 'This role cannot perform that action.');
    };
  }

  async function register(input: z.infer<typeof registration>) {
    check(input.email !== adminEmail, 409, 'EMAIL_TAKEN', 'Email already reserved.');
    const salt = randomBytes(16).toString('hex');
    const hash = (await derive(input.password, salt, 64)) as Buffer;
    const actor: Actor = {
      _id: randomUUID(),
      zone: 'city',
      role: input.role,
      home: input.location,
      email: input.email,
      passwordHash: salt + '.' + hash.toString('hex')
    };
    try {
      await store.transaction(async (session) => {
        await store.actors.insertOne(actor, { session });
        if (actor.role === 'rider') {
          await store.riders.insertOne(makeRider(actor, input.capacity, new Date(0)), { session });
        }
      });
    } catch (error) {
      if (duplicate(error)) throw new ApiError(409, 'EMAIL_TAKEN', 'Email already registered.');
      throw error;
    }
    return issue(actor);
  }

  async function login(input: z.infer<typeof credentials>) {
    if (adminEmail === input.email && env.ADMIN_PASSWORD) {
      const expected = Buffer.from(env.ADMIN_PASSWORD);
      const provided = Buffer.from(input.password);
      check(
        expected.length === provided.length && timingSafeEqual(expected, provided),
        401,
        'LOGIN_FAILED',
        'Invalid credentials.'
      );
      return issue({ _id: 'admin', role: 'admin', zone: 'city', home: { lat: 0, lng: 0 } });
    }
    const actor = await store.actors.findOne({ email: input.email });
    const [salt, hash] = actor?.passwordHash?.split('.') ?? ['missing', ''];
    const supplied = (await derive(input.password, salt, 64)) as Buffer;
    check(
      actor && hash && timingSafeEqual(supplied, Buffer.from(hash, 'hex')),
      401,
      'LOGIN_FAILED',
      'Invalid credentials.'
    );
    return issue(actor);
  }

  async function seed(input: z.infer<typeof actorBatch>, zone = 'eval') {
    const actors: Actor[] = [];
    const riders: Rider[] = [];
    const expiresAt = new Date(Date.now() + 86400_000);
    async function group(n: number, role: Role) {
      return Promise.all(
        Array.from({ length: n }, async () => {
          const actor: Actor = { _id: randomUUID(), zone, home: input.near, role, expiresAt };
          actors.push(actor);
          if (role === 'rider') riders.push(makeRider(actor, input.rider_capacity, new Date()));
          const { id, token } = await issue(actor);
          return { id, token };
        })
      );
    }
    const result = {
      riders: (await group(input.riders, 'rider')).map((actor) => ({
        ...actor,
        capacity: input.rider_capacity
      })),
      restaurants: await group(input.restaurants, 'restaurant'),
      customers: await group(input.customers, 'customer')
    };
    if (actors.length) await store.actors.insertMany(actors);
    if (riders.length) await store.riders.insertMany(riders);
    return result;
  }
  return { allow, login, register, seed };
}
