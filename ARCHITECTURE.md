# How an order reaches a rider

The HTTP service owns authentication, payment verification and status transitions. A timer-driven worker reads a durable queue stored on orders. An SSE gateway publishes customer snapshots after committed changes. All three run in one Node process and share a MongoDB connection pool.

```mermaid
flowchart LR
    C[Customer] -->|Create and track| API[Fastify API]
    K[Restaurant] -->|Accept and mark ready| API
    P[Mock provider] -->|Signed event| API
    R[Rider] -->|Ping and accept| API
    API -->|Atomic writes| DB[(MongoDB replica set)]
    DB -->|Due READY orders| W[Dispatch worker]
    W -->|Nearest rider search| DB
    W -->|Reserve slot and write offer| DB
    DB -->|Read current order and GPS| S[SSE gateway]
    API -->|Notify after commit| S
    S -->|Status, coordinates and ETA| C
    C -->|Question| A[Support tools]
    A -->|Authorized reads| DB
```

## Storage and invariants

| Collection | Fields that matter | Index or guard |
| --- | --- | --- |
| `actors` | Role, zone, home coordinates, password hash for persisted accounts | Unique sparse email, optional TTL |
| `riders` | Latest GeoJSON point, server receipt time, capacity, slot version, bounded array of reservations and active trips | Zone + 2dsphere + freshness, version comparison on slot writes |
| `orders` | Customer, restaurant, item snapshot, total, status history, payment, queue deadline, offer and assignment | Unique customer + key, unique sparse payment event and offer IDs, due-time index, status + update time |

The payment receipt and dispatch deadline are embedded in the order. Keeping both there removes a second write that could otherwise fail after changing status. Only demo and evaluation records have an expiry date. Location freshness is checked on reads and reservation writes, independently of MongoDB's asynchronous TTL cleanup.

## Lifecycle

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED: Payment verified and kitchen accepts
    ACCEPTED --> READY: Kitchen finishes
    READY --> PICKED_UP: Assigned rider picks up
    PICKED_UP --> DELIVERED: Assigned rider completes trip
    PLACED --> CANCELLED
    ACCEPTED --> CANCELLED
    READY --> CANCELLED
    CANCELLED --> [*]
    DELIVERED --> [*]
```

Payment success stores a receipt. A separate restaurant action accepts the order. A rider's acceptance stores an assignment while the food is still `READY`. Cancellation before pickup releases a pending or accepted slot within the same transaction. Delivery also releases the slot. The history records each valid status exactly once.

Order creation inserts a new document under a unique `(customerId, key)` pair. On a duplicate key the server compares a fingerprint of the normalized checkout. Identical requests return the existing order. A changed request returns `409 KEY_REUSED`. Payment uses one conditional update matching an unpaid, placed order with the correct amount. A globally unique event index prevents one event from paying two orders.

## Dispatch and concurrency

1. The restaurant's `READY` write sets `dueAt` in the same transaction. The request can return immediately. No rider selection occurs in the handler.
2. The worker takes up to 32 due jobs, oldest first. It drains full batches back to back and checks again after 300 ms when the queue is light. A restart finds any outstanding deadlines.
3. MongoDB's `$near` query sorts fresh riders with available slots by distance. It excludes previously tried riders in the current round. The normal radius is 3 km. Ten nearby jobs in a batch, or 15 seconds waiting, expands it to 5 km. The closest eligible rider still wins.
4. On success one transaction updates the exact queued order and the chosen rider. It matches the original order deadline and checks the rider's slot version and last ping. A failed comparison aborts both changes. The next drain reads a fresh candidate.
5. One order document holds one current offer. The corresponding rider slot reserves capacity for 30 seconds. Occupied slots are accepted assignments plus unexpired reservations. The worker adds a slot only below capacity.
6. Acceptance requires the matching rider, current offer ID, unexpired reservation and fresh location. The transaction changes that reservation into a non-expiring active slot, stores the assignment, and removes the offer and queue deadline. A duplicate accept cannot create another slot.
7. At expiry, the old slot no longer counts towards capacity. The original deadline makes the order due again. The next eligible rider gets a new offer ID. If everyone has been tried, a two-second retry begins another round. A late client receives 409 even if the worker has yet to run.

**Why a race is safe.** Two workers can read the same nearest rider. Only one writer can commit against that rider's version. If two workers race on one order with different candidates, only one can change the original `dueAt`. A write conflict retries through the MongoDB driver. A stale reservation comparison aborts, leaving the job queued. Tests exercise both reservation contention and competing accepts.

## Location and tracking

A ping is one indexed update to the rider document. It overwrites the old point and uses the database clock for `seenAt`. Coordinates enter the API as `{lat,lng}` and are stored in GeoJSON order `[lng,lat]`. At a five-second interval, 100 moving riders produce roughly 20 location writes per second. No unbounded GPS history accumulates.

A subscriber must own the order or be an administrator. Opening the stream sends the latest snapshot. Status commits and pings notify only the relevant order listeners. The gateway coalesces overlapping reads, reconciles every five seconds, and closes slow connections so a client can reconnect. A silent rider becomes ineligible at 60 seconds. An existing assignment remains intact to avoid dispatching a second courier for food that may already be in transit. Stale locations and ETAs are withheld. Delivered and cancelled orders never expose a continuing GPS feed.

A pair can share a route if both pickups are within 400 m, the drop-offs are within 900 m and the first pickup has yet to happen. The rider endpoint returns a stop list with outstanding pickups first, then nearest drop-offs. Each customer sees only their own estimate. The ETA sums great-circle leg distances, adds a 25% road allowance, assumes 22 km/h, and budgets 60 seconds per pickup and 30 seconds per earlier drop. This is a reproducible estimate. It cannot account for road closures or actual traffic.

## Support

A multinomial Naive Bayes intent classifier chooses tracking, delay or out-of-scope wording. `get_order` enforces ownership, `get_tracking` reads the same projection as the SSE gateway and `classify_delay` maps evidence to an operations category. Payment pending, restaurant confirmation, long kitchen wait, rider search, offline rider, pickup wait and prolonged transit are distinct conditions. Without evidence the response says no delay has been confirmed. The model never supplies a status, invents a cause or changes data.

## Trade-offs and scaling

- MongoDB transactions need a replica set. Embedding the queue avoids another service and a dual-write failure. Polling consumes reads even when idle. An active worker is needed for timely reassignment.
- The current worker processes reservations serially per batch to reduce hot-rider contention. A larger fleet could partition work by city and bounded geographic cell. Keep the conditional assignment and capacity checks as the final authority across boundaries.
- A busy rider's pings and reservations share one document. At higher ingest volume, move latest coordinates to a dedicated geo store with short expiry, leaving durable capacity in the transaction store. Recheck freshness before committing.
- Notifications and rate counters are process-local. Other instances see updates at the next reconciliation. A shared event bus and distributed rate limiter would reduce cross-instance latency and enforce a global budget.
- Mock checkout trusts client-supplied prices. A real deployment would require a catalog, restaurant onboarding, fraud controls, refunds, access revocation, monitoring and a private payment secret. Keep evaluation mode off for real workloads.
- A local burst test checks race behavior. It cannot establish sustained production throughput or hosting availability. Free instances have cold starts and database throughput limits.
