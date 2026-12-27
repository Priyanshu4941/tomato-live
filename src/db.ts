import { MongoClient, MongoServerError, type ClientSession } from 'mongodb';
import type { Actor, Order, Rider } from './model.js';

export function duplicate(error: unknown) {
  return error instanceof MongoServerError && error.code === 11000;
}

export async function connect(uri: string, name: string) {
  const client = new MongoClient(uri, {
    maxPoolSize: 32,
    serverSelectionTimeoutMS: 8000,
    retryWrites: true
  });
  const db = client.db(name);
  const actors = db.collection<Actor>('actors');
  const riders = db.collection<Rider>('riders');
  const orders = db.collection<Order>('orders');

  try {
    const hello = await db.command({ hello: 1 });
    if (!hello.setName && hello.msg !== 'isdbgrid') {
      throw new Error('Dispatch requires a replica set. Use npm run local or MongoDB Atlas.');
    }
    await Promise.all([
      actors.createIndex({ email: 1 }, { unique: true, sparse: true }),
      riders.createIndex({ zone: 1, position: '2dsphere', seenAt: 1 }),
      orders.createIndex({ customerId: 1, key: 1 }, { unique: true }),
      orders.createIndex({ 'payment.eventId': 1 }, { sparse: true, unique: true }),
      orders.createIndex({ dueAt: 1 }, { sparse: true }),
      orders.createIndex({ 'offer.id': 1 }, { sparse: true, unique: true }),
      orders.createIndex({ status: 1, updatedAt: 1 }),
      ...[actors, riders, orders].map((c) => c.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }))
    ]);
  } catch (error) {
    await client.close();
    throw error;
  }

  async function transaction<T>(work: (session: ClientSession) => Promise<T>) {
    return client.withSession((session) =>
      session.withTransaction(work, {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
        readPreference: 'primary'
      })
    );
  }

  return {
    actors,
    riders,
    orders,
    transaction,
    ping: () => db.command({ ping: 1 }),
    close: () => client.close()
  };
}

export type Store = Awaited<ReturnType<typeof connect>>;
