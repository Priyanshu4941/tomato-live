# Tomato Live

An order dispatch API for a city food delivery service. A restaurant marks a paid order ready, a worker reserves a nearby rider's capacity, and the customer follows the trip over Server-Sent Events.

The server, worker and demo run together. Node.js 22, TypeScript, Fastify, Zod and a MongoDB replica set are the only runtime requirements. The demo uses simulated coordinates, a schematic map and mock payments.

[Architecture](ARCHITECTURE.md) · [Deployment](docs/DEPLOY.md) · [Integration tests](tests/integration.test.ts) · [Load simulator](scripts/simulate.ts)

## Try it locally

Install Node.js 22 or later. From the repository root run

```sh
npm ci
npm run local
```

On Windows, `start-local.cmd` also starts the demo. The first local run downloads the MongoDB server binary and needs an internet connection. This mode binds to loopback, starts a disposable single-node replica set, enables test actors and generates a fresh JWT key. Data disappears when it stops.

1. Open [the console](http://127.0.0.1:3000/) and select **Run delivery**. The browser calls the same order, offer, payment and tracking handlers used by API clients.
2. Ask **Where is my order?** while the rider moves. Expand **Event stream** to inspect the JSON snapshots.
3. Open [Swagger UI](http://127.0.0.1:3000/docs) for interactive requests. The machine-readable schema is at [OpenAPI JSON](http://127.0.0.1:3000/openapi.json).
4. Run `npm run smoke` in a second terminal for an independent end-to-end check. It fails if the ETA does not fall after the rider gets closer.

## Test accounts and authentication

When `ENABLE_EVAL=true`, send this body to `POST /api/eval/actors` without authentication.

```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 12.9716, "lng": 77.5946 },
  "rider_capacity": 2
}
```

The response has `riders`, `restaurants` and `customers` arrays. Each member has an `id` and `token`. Riders also have `capacity`. Copy the relevant token into Swagger's **Authorize** dialog, or send `Authorization: Bearer <token>`. Evaluation riders start online at `near`. Send new positions to establish their actual distance. Test data expires after 24 hours.

| Account | How to sign in |
| --- | --- |
| Customer, restaurant, rider | Use a token from the actor endpoint. Each JWT lasts 12 hours. |
| Local admin | `POST /api/auth/login` with email `ops@example.test` and password `local-admin-only`, only under `npm run local` |
| Deployment admin | Use `ADMIN_EMAIL` and `ADMIN_PASSWORD` from the hosting environment. Public registration excludes admin. |
| Persistent users | `POST /api/auth/register` with `email`, `password`, `role` and `location`, then `POST /api/auth/login` with email and password |

Demo sessions have their own rider pool. Test API actors share an evaluation pool, separate from registered accounts. Only use synthetic data on an evaluation deployment.

## Order flow

| Actor | Request | Effect |
| --- | --- | --- |
| Customer | `POST /api/orders` with `Idempotency-Key` | Creates one `PLACED` order and returns `id`, `status` and `total` |
| Payment provider | `POST /api/payments/webhook` | Records a verified, exact-amount payment once |
| Restaurant | `POST /api/orders/:id/status` | Send `{"status":"ACCEPTED"}`, then `{"status":"READY"}` |
| Rider | `POST /api/riders/:id/location` | Send `{"lat":12.971,"lng":77.595}` every five seconds |
| Rider | `GET /api/riders/:id/offers` | Read `offers[]` containing `offer_id`, `order_id`, expiry and route |
| Rider | `POST /api/riders/:id/offers/:offerId/accept` | Claims a live reservation. Order remains `READY` until pickup. |
| Rider | `POST /api/orders/:id/status` | Send `PICKED_UP` and then `DELIVERED` |
| Owner or authorized participant | `GET /api/orders/:id` | Read payment state, assignment, ETA and status history |
| Customer | `GET /api/orders/:id/track` | Subscribe to the order over SSE |
| Customer | `POST /api/support/ask` | Send `{"order_id":"…","question":"Why is it late?"}` |
| Admin | `GET /api/admin/delays` | Inspect the oldest 100 open orders and counts by reason |

An example create body follows. Use a new idempotency key for each distinct checkout.

```json
{
  "restaurant_id": "replace-with-restaurant-id",
  "items": [{ "name": "Masala dosa", "qty": 2, "price": 120 }],
  "delivery_location": { "lat": 12.9801, "lng": 77.602 }
}
```

Pickup comes from the restaurant account. Delivery defaults to the customer's registered location. Priced items determine the total in hundredths to avoid floating point addition errors. For clients without item pricing the mock checkout also accepts a positive `total`. The payment must use the same units. The demo uses rupees. A real checkout would price against a server-owned menu.

An identical retry returns the current order with HTTP 200. The original creation returns 201. A different checkout using that key for the same customer returns 409. Customers, restaurants and admins can cancel before pickup with `CANCELLED`. A rider can update only a trip assigned to that rider. A delivered or cancelled order is terminal.

All API errors use the same envelope. For example, an unpaid acceptance returns HTTP 409.

```json
{"error":{"code":"PAYMENT_REQUIRED","message":"Payment has not succeeded."}}
```

### Payment verification

Send `Content-Type: application/json`. The event body has the following form.

```json
{"id":"evt-208","type":"payment.succeeded","data":{"order_id":"replace-with-id","amount":240}}
```

The provider computes HMAC-SHA256 over the decimal Unix timestamp, a literal period and the original JSON bytes. Send `X-Signature: t=<seconds>,v1=<hex digest>`. A signature older than five minutes, a future timestamp outside that window or a mismatched digest fails. A duplicate event or second payment returns 409 without applying another payment. [The client](scripts/client.ts) shows how to sign and send the same bytes.

### Live updates and support

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" "$BASE_URL/api/orders/$ORDER_ID/track"
```

A connection begins with a JSON snapshot in an SSE `data` field. Each change includes `status`, `rider_location`, `rider_online`, `eta_seconds` and `eta_minutes`. Reconnect for the latest snapshot. Browser clients use streaming `fetch` to keep bearer tokens out of URLs. The gateway sends a heartbeat every 15 seconds. Connections recycle after 30 minutes.

The support endpoint uses a small local text classifier and read-only tools named `get_order`, `get_tracking` and `classify_delay`. It handles tracking and delay questions in English, Hindi and common Hinglish phrases. The order owner check happens before any answer. Unknown causes stay unknown. No external model key or customer-data transfer is needed.

## Verification

In a local run with Node 22 and MongoDB 8.0.17, 100 simulated riders delivered 300 orders in 17.874 seconds. The simulator recorded 400 pings, a peak of two orders per rider and zero duplicate assignments. Trips use accelerated timing. Hosted latency and free-tier throttling can change the results.

| Command | What it checks |
| --- | --- |
| `npm run typecheck` | Server, scripts and test types |
| `npm run build` | Production JavaScript output in `dist/` |
| `npm test` | Disposable database, HTTP integration, concurrency, SSE and negative cases |
| `npm run test:timing` | Worker restart, real 30-second offer rotation, 60-second offline threshold and recovery |
| `npm run smoke` | Running server, signed payment, offer, support and streamed delivery |
| `npm run simulate` | Running server, 200 checkouts, 100 moving riders and delivery assertions |

Set `ORDERS=300` for the two-minute workload. In PowerShell use

```powershell
$env:ORDERS = "300"
$env:SIM_LAT = "13.08"
npm run simulate
```

On repeated runs, change `SIM_LAT` by at least 0.1 degree or let old riders go offline for 60 seconds. This keeps the previous test fleet from receiving new offers. The simulator exits on repeated assignment, excess capacity or a missed delivery. For remote checks set `BASE_URL` and `WEBHOOK_SECRET` in the process environment. Run load tests only on your own isolated instance.

## Feature status

| Area | Implementation | Check |
| --- | --- | --- |
| M1–M2 | JWT roles, input validation, scoped idempotency, legal transitions | Concurrent retries, invalid credentials, cross-user reads, skipped steps |
| M3–M4 | 2dsphere index, latest ping, durable queue, expiring offers, atomic reservations | Real deadlines, rider contention, parallel accepts, cancellation races |
| M5–M6 | SSE, route ETA, signed webhook, unique payment event | Moving rider, stale signature, byte changes, amount mismatch, replay |
| M7 | Intent model, authorized tools and operational delay categories | Missing order, wrong owner, payment wait, rider offline |
| G1–G2 | Transactional integration suite and HTTP simulator | Local replica set and moving fleet |
| Extras | Two-stop batching, demand-based dispatch radius, rate limits, live demo | Shared route, surge-only rider, 429 response and end-to-end smoke |

## Persistent setup

The server reads `MONGODB_URI` from the environment and selects the database named by `DB_NAME`. On Render, set those variables in **Environment**. For local Atlas development, use an untracked `.env` file instead. The disposable `npm run local` command always uses its own database.

Copy [.env.example](.env.example) to `.env`, set the database and signing values, then run `npm run build` and `npm start`. A replica set is required for multi-document transactions. The service creates indexes automatically. `npm run dev` watches TypeScript files using the same persistent environment. For Render and Atlas, follow [the deployment guide](docs/DEPLOY.md).

## AI usage log

OpenAI Codex assisted with the dispatch design, TypeScript implementation, demo, documentation and local tests. The [support classifier](src/support.ts) runs locally.
