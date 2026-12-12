# Lowest Unique Bid Platform — Backend Specification (Node.js)

Dec 8, 2026 · Mamush

## How to use this spec

Build the backend in 15 sections, B1 to B15, one session per section, in order. Every
section has the same parts: **Goal**, **Depends on**, **Build**, **Rules** and
**Acceptance criteria**. Finish a section and prove its acceptance criteria with passing
tests before starting the next one.

The reference sections (Product summary, Tech stack, Architecture, Conventions, Database
schema, API reference) are not built on their own. Every section prompt should include
them as context.

### Build order across both docs

| Phase | Backend | Frontend | What works at the end |
|---|---|---|---|
| 1. Foundation | B1 | F1, F2 | Both apps run locally against a local Postgres |
| 2. Accounts | B2, B3 | F3 | Register, verify phone by OTP, log in, profile |
| 3. Auctions | B4 | F4, F5 | Admin creates auctions; public list and detail pages |
| 4. Bidding | B5, B6 | F6, F7 | Pay entry fees (mock provider) and place bids |
| 5. Winning | B7, B8 | F8, F13 | Winner computed; live bid status |
| 6. Winner checkout | B9 | F9 | Winner pays and gives a delivery address |
| 7. Safety | B10, B13 | F10 | Spending limits, self-exclusion, rate limits |
| 8. Operations | B11, B12, B14 | F11, F12 | SMS notifications, admin panel, content pages |
| 9. Launch | B15 | F14, F15 | Full test suite, deployment, SEO |

## Product summary and game rules

The platform runs lowest unique bid auctions. The lowest amount that exactly one person
bid wins the prize, and the winner buys it for that amount. The site is in Amharic and
English, prices are in Ethiopian Birr (ETB), and users must be 18 or older. The reference
product is HuluBid.

### Rules the backend enforces

| Rule | Behaviour |
|---|---|
| Bid amount | Any amount from the auction's `minBid` to `maxBid`, in steps of `bidStep` (default 0.01 ETB = 1 santim) |
| Several bids | A user may place many bids in one auction, each with a different amount. The same user can never bid the same amount twice in one auction. |
| Entry fee | A fixed, non-refundable fee per bid, set per auction (for example ETB 100). Paid per checkout with Telebirr or CBE Birr. There is no wallet or stored balance. |
| When a bid counts | Only when the payment provider confirms payment at or before the auction's `closesAt` |
| Winner | The lowest amount that has exactly one confirmed bid |
| No unique amount | No winner. The auction ends as `NO_WINNER`. There is never a draw or lottery. |
| Winner payment | The winner pays the winning amount plus the auction's delivery fee within 48 hours of results |
| Late payments | A payment the provider confirms after `closesAt` does not create a valid bid. It is refunded (see B5). |
| Responsible play | Weekly and monthly spending limits, breaks and self-exclusion. Lowering a limit is immediate; raising it waits 24 hours. |
| Age | 18+. Date of birth is collected at registration and checked. |

### Worked example

An auction closes with six confirmed bids.

| Amount (ETB) | Bidders | Unique? |
|---|---|---|
| 1.00 | Abebe, Sara | No |
| 1.37 | Kebede | Yes, and lowest unique |
| 2.10 | Hana, Dawit | No |
| 3.05 | Sara | Yes |

Kebede wins and buys the prize for ETB 1.37 plus delivery. Sara's ETB 3.05 is unique but
not the lowest unique, so it does not win. If Kebede had not bid, Sara would win at ETB
3.05.

### Decisions to confirm before launch

- **Winner does not pay in 48 hours.** Default: the prize goes to the next lowest unique
  bid, up to 2 more times (`WINNER_FALLBACK_MAX`). Alternative: forfeit with no new winner.
- **Late payments.** Default: refund the entry fee.
- **What bidders see before close.** Default: each user sees the live status of their own
  bids (lowest unique, unique, not unique), and nobody sees other users' amounts. Set per
  auction (B8).
- **Licensing.** Confirm with an Ethiopian lawyer whether this format needs a licence from
  the national lottery regulator, and what identity checks that licence requires.

## Tech stack

NestJS (Node.js, TypeScript) API on PostgreSQL, deployed as a cPanel Node.js app on shared
hosting. No Docker, no Redis, no always-on background process: PostgreSQL does everything
(data, job queue, live counters, rate limits). A cPanel cron job runs the timed work every
minute.

| Layer | Choice | Why |
|---|---|---|
| Runtime | Node.js newest LTS cPanel offers (22 or 24); TypeScript strict | cPanel runs Node apps through Phusion Passenger |
| Framework | NestJS 11+ | Modules, DI, guards, validation built in |
| Database | PostgreSQL 13+ | Transactions, row locks, SKIP LOCKED, partial unique indexes |
| ORM | Prisma with `@prisma/adapter-pg` | Typed queries and migrations; driver adapter avoids native engine binaries |
| Background jobs | A `Job` table in Postgres, run by `dist/cron.js` from a cPanel cron job every minute | No Redis or worker process needed |
| Live counters | `AuctionAmount` and `AuctionStats` tables updated in the same transaction that confirms a bid | Instant lowest-unique checks without Redis |
| Live updates | Short polling of small, cacheable endpoints (B8) | WebSockets unreliable behind Passenger |
| Rate limits | Postgres-backed counters for auth and bid routes | Shared across all Passenger processes |
| Validation | class-validator + class-transformer DTOs; Zod for env config | Every request body validated |
| Auth | `@nestjs/jwt`, Argon2id password hashing | Short-lived access tokens, rotating refresh tokens |
| Payments | Provider adapters: Chapa (telebirr, CBE Birr, M-Pesa, E-Birr), direct Telebirr and CBE Birr later, Mock for development | One interface; swappable |
| SMS | Provider adapter (Ethiopian SMS gateway) plus a console provider | OTP and notifications |
| File storage | Cloudflare R2 (S3-compatible), or a folder on the cPanel disk | Auction images |
| API docs | `@nestjs/swagger` (OpenAPI 3) | Frontend generates its typed client |
| Logging | `nestjs-pino`, JSON lines to `logs/app.log` with daily rotation | cPanel has no log service |
| Testing | Jest, Supertest, a real test Postgres database | Real database in tests, especially for winning logic |
| Tooling | pnpm workspaces, Turborepo, ESLint, Prettier, Husky | Monorepo shared with the frontend |
| CI and deploy | GitHub Actions builds, uploads over SSH (or cPanel Git), restarts the app | Shared hosts lack memory to build on the server |
| Edge | Cloudflare (free plan) in front of the site and API | HTTPS, caching, spike protection |

Chapa's direct charge API accepts `telebirr`, `mpesa`, `cbebirr`, `ebirr` and `enat_bank`
as payment types, and expects a verify call before value is given.

**Growth path.** When shared hosting is outgrown, move to a VPS and add Redis, a BullMQ
worker and WebSockets behind the same module interfaces (`JobsService`,
`LiveCountersService`, `LiveUpdatesService`). No game logic changes.

## System architecture

The Next.js app talks to one NestJS API over HTTPS; live screens poll small endpoints. A
cPanel cron job runs `dist/cron.js` every minute from the same code, doing every timed
step: open, close, results, payment expiry, refunds and SMS. PostgreSQL holds everything,
including the job queue and the live counters.

Payment providers talk only to the API, through checkout, verify and webhook calls.
Passenger may start, stop or run several copies of the API at any time, so nothing lives
in process memory: every piece of state is in Postgres.

### Design choices

- **Modular monolith, not microservices.** One codebase and one database keep bid and
  payment transactions simple.
- **Postgres for everything.** Jobs, live counters and rate limits are ordinary tables.
- **Cron instead of a worker.** Passenger stops idle apps, so in-process timers cannot be
  trusted. The cron runner claims due rows from the `Job` table each minute. Bidding never
  waits for cron: B6 checks the clock on every request, and the public API reports an
  auction past `closesAt` as closed even before cron updates it.
- **Polling instead of WebSockets.** Small JSON endpoints with short cache times (B8) give
  updates within 5 to 15 seconds.
- **Verify, never trust.** A webhook only triggers a verify call to the provider; that call
  decides whether money arrived.
- **Ready to grow.** Jobs, counters and live updates sit behind interfaces.

### Before you start: check your cPanel

- "Setup Node.js App" available, Node 22 or newer.
- PostgreSQL databases enabled (13 or newer).
- Cron jobs can run every minute.
- SSH access on.
- Two domains/subdomains: `example.et` (web) and `api.example.et` (API), both with AutoSSL.
- Memory limit per process at least 1 GB.

## Project structure and coding conventions

### Repository layout

```
lub-platform/
├─ apps/
│  ├─ api/                   # NestJS backend (this spec)
│  └─ web/                   # Next.js frontend (frontend spec)
├─ packages/
│  └─ shared/                # enums, money helpers, error codes, generated API types
├─ docs/
│  ├─ backend-spec.md
│  └─ frontend-spec.md
├─ .env.example              # every env variable, documented
├─ CLAUDE.md
├─ pnpm-workspace.yaml
└─ turbo.json
```

### Backend layout

```
apps/api/
├─ prisma/
│  ├─ schema.prisma
│  ├─ migrations/
│  └─ seed.ts
├─ src/
│  ├─ main.ts                # API entry; Passenger startup file is dist/main.js
│  ├─ cron.ts                # cron entry; cPanel runs node dist/cron.js
│  ├─ app.module.ts
│  ├─ config/                # env schema (Zod), typed ConfigService
│  ├─ common/                # filters, guards, interceptors, decorators, pagination, money.ts, clock.ts
│  ├─ infra/                 # prisma.service.ts, storage.service.ts
│  └─ modules/
│     ├─ health/
│     ├─ auth/               # register, login, refresh, OTP
│     ├─ users/              # profile, age, account status
│     ├─ auctions/           # CRUD, lifecycle, public listing
│     ├─ payments/           # payment intents, webhooks, providers/
│     ├─ bids/               # bid placement, bid status
│     ├─ results/            # winning logic engine
│     ├─ live/               # polling endpoints, live counters (B8)
│     ├─ jobs/               # Job table runner and handler registry (B14)
│     ├─ orders/             # winner checkout and fulfilment
│     ├─ limits/             # spending limits, self-exclusion
│     ├─ notifications/      # SMS and in-app, providers/
│     ├─ admin/              # admin-only controllers
│     └─ audit/              # audit log
└─ test/
   ├─ e2e/
   └─ factories/
```

Each module folder holds `*.module.ts`, `*.controller.ts`, `*.service.ts`, `dto/`,
`*.spec.ts` and, where needed, `*.jobs.ts` for job handlers (B14).

### Conventions

- **Money.** Every amount is an integer number of santim (`Int` in Prisma, `number` in
  TypeScript, never a float). API fields carry the suffix `Santim`, e.g.
  `amountSantim: 137` means ETB 1.37. Conversion to and from text lives only in
  `packages/shared/money.ts` (`parseEtb("1.37")` → `137`, `formatEtb(137)` → `"1.37"`).
- **Time.** Store `timestamptz` in UTC. The API returns ISO-8601 UTC strings. All code
  reads the time from an injectable `Clock` service so tests can freeze and move time.
- **IDs.** UUID v7 strings (sortable by creation time).
- **API prefix.** All routes start with `/api/v1`.
- **Responses.** Success returns the resource or `{ data, meta }` for lists. Lists use
  cursor pagination: `?cursor=<id>&limit=20` and `meta.nextCursor`.
- **Errors.** Every error is
  `{ "error": { "code": "BID_DUPLICATE_AMOUNT", "message": "...", "details": {} } }` with
  the right HTTP status. Codes are constants in `packages/shared/errors.ts`.
- **Validation.** A global `ValidationPipe` with `whitelist: true` and
  `forbidNonWhitelisted: true`.
- **Transactions.** Anything that changes bids, payments or auction status runs in one
  Prisma transaction. Status changes use a conditional update (`WHERE status = <expected>`).
- **Idempotency.** POST endpoints that create payments accept an `Idempotency-Key` header;
  a repeat with the same key returns the first response.
- **Roles.** `USER`, `SUPPORT`, `ADMIN`. Guard routes with `@Roles()`; admin routes live
  under `/api/v1/admin`.
- **Logging.** Never log OTP codes, passwords, tokens or full payment callbacks. Mask phone
  numbers as `+2519****5678`.
- **Tests.** Unit tests next to the code (`*.spec.ts`); end-to-end tests in `test/e2e`
  against a real test Postgres database.

### Common error codes

| Code | HTTP | Meaning |
|---|---|---|
| `VALIDATION_FAILED` | 400 | Body or query failed validation |
| `UNAUTHENTICATED` | 401 | Missing or expired access token |
| `FORBIDDEN` | 403 | Wrong role or account not allowed |
| `PHONE_NOT_VERIFIED` | 403 | User must verify phone first |
| `ACCOUNT_SUSPENDED` | 403 | Admin suspended the account |
| `SELF_EXCLUDED` | 403 | User is on a break or self-excluded |
| `OTP_INVALID` | 400 | Wrong or expired code |
| `OTP_RATE_LIMITED` | 429 | Too many OTP requests |
| `AUCTION_NOT_OPEN` | 409 | Auction is not accepting bids |
| `BID_OUT_OF_RANGE` | 400 | Amount below `minBid` or above `maxBid` |
| `BID_INVALID_STEP` | 400 | Amount is not a multiple of `bidStep` |
| `BID_DUPLICATE_AMOUNT` | 409 | User already has this amount in this auction |
| `BID_LIMIT_REACHED` | 409 | User reached `maxBidsPerUser` |
| `SPENDING_LIMIT_EXCEEDED` | 409 | Entry fees would exceed the user's limit |
| `PAYMENT_PROVIDER_ERROR` | 502 | Provider failed or timed out |
| `RATE_LIMITED` | 429 | Too many requests |

Other codes used by sections: `NOT_FOUND` (404), `INVALID_CREDENTIALS` (401),
`LOGIN_LOCKED` (429), `UNDER_AGE` (400), `PHONE_TAKEN` (409), `CSRF_FAILED` (403),
`TERMS_UPDATE_REQUIRED`, `ORDER_PENDING` (409), `AUCTION_FROZEN_FIELD` (409),
`TOO_MANY_PENDING_PAYMENTS` (409), `DELIVERY_DETAILS_REQUIRED` (409),
`BIDS_HIDDEN_UNTIL_CLOSE` (403).

## Database schema

The whole schema is created in B1 so later sections never fight over migrations. Two rules
hold it together: money is `Int` santim, and a user can hold each bid amount only once per
auction, which a partial unique index enforces.

### Prisma schema (`apps/api/prisma/schema.prisma`)

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

enum Role          { USER SUPPORT ADMIN }
enum UserStatus    { ACTIVE SUSPENDED CLOSED }
enum Language      { am en }
enum OtpPurpose    { REGISTER LOGIN RESET_PASSWORD CHANGE_PHONE }
enum AuctionStatus { DRAFT SCHEDULED OPEN CLOSED RESULTED NO_WINNER CANCELLED COMPLETED UNCLAIMED }
enum FeedbackMode  { BLIND OWN_STATUS }
enum BidStatus     { PENDING_PAYMENT CONFIRMED EXPIRED LATE REFUNDED DISQUALIFIED }
enum PaymentPurpose{ ENTRY_FEE WINNER_ORDER }
enum PaymentStatus { CREATED PENDING PAID FAILED EXPIRED REFUND_PENDING REFUNDED }
enum Provider      { MOCK CHAPA TELEBIRR CBE_BIRR }
enum OrderStatus   { AWAITING_PAYMENT PAID PREPARING SHIPPED DELIVERED FORFEITED }
enum LimitPeriod   { WEEKLY MONTHLY } // changed 2026-12-11: no daily cap, see ROADMAP "No daily spending cap"
enum ExclusionType { BREAK SELF_EXCLUSION }

model User {
  id              String     @id @default(uuid(7)) @db.Uuid
  phone           String     @unique              // E.164, e.g. +251911234567
  phoneVerifiedAt DateTime?
  fullName        String
  passwordHash    String
  dateOfBirth     DateTime   @db.Date
  language        Language   @default(am)
  role            Role       @default(USER)
  status          UserStatus @default(ACTIVE)
  termsVersion    String
  termsAcceptedAt DateTime
  createdAt       DateTime   @default(now())
  updatedAt       DateTime   @updatedAt
  bids            Bid[]
  payments        Payment[]
  sessions        Session[]
  orders          Order[]
  limits          SpendingLimit[]
  exclusions      SelfExclusion[]
  notifications   Notification[]
}

model OtpCode {
  id         String     @id @default(uuid(7)) @db.Uuid
  phone      String
  purpose    OtpPurpose
  codeHash   String
  attempts   Int        @default(0)
  expiresAt  DateTime
  consumedAt DateTime?
  createdAt  DateTime   @default(now())
  @@index([phone, purpose, createdAt])
}

model Session {
  id        String    @id @default(uuid(7)) @db.Uuid
  userId    String    @db.Uuid
  user      User      @relation(fields: [userId], references: [id])
  tokenHash String    @unique   // SHA-256 of the refresh token
  familyId  String    @db.Uuid  // all rotations of one login share a family
  userAgent String?
  ip        String?
  expiresAt DateTime
  revokedAt DateTime?
  createdAt DateTime  @default(now())
  @@index([userId])
}

model Auction {
  id                String        @id @default(uuid(7)) @db.Uuid
  slug              String        @unique
  titleAm           String
  titleEn           String
  descriptionAm     String
  descriptionEn     String
  images            String[]                    // storage keys, first = cover
  retailValueSantim Int
  minBidSantim      Int           @default(1)
  maxBidSantim      Int
  bidStepSantim     Int           @default(1)
  entryFeeSantim    Int
  deliveryFeeSantim Int           @default(0)
  maxBidsPerUser    Int?
  feedbackMode      FeedbackMode  @default(OWN_STATUS)
  featured          Boolean       @default(false)
  startsAt          DateTime
  closesAt          DateTime
  resultsAt         DateTime                    // >= closesAt + settlement window
  status            AuctionStatus @default(DRAFT)
  cancelReason      String?
  createdById       String        @db.Uuid
  createdAt         DateTime      @default(now())
  updatedAt         DateTime      @updatedAt
  bids              Bid[]
  result            AuctionResult?
  orders            Order[]
  @@index([status, closesAt])
}

model Bid {
  id           String    @id @default(uuid(7)) @db.Uuid
  auctionId    String    @db.Uuid
  auction      Auction   @relation(fields: [auctionId], references: [id])
  userId       String    @db.Uuid
  user         User      @relation(fields: [userId], references: [id])
  amountSantim Int
  status       BidStatus @default(PENDING_PAYMENT)
  paymentId    String    @db.Uuid
  payment      Payment   @relation(fields: [paymentId], references: [id])
  confirmedAt  DateTime?
  createdAt    DateTime  @default(now())
  @@index([auctionId, status, amountSantim])
  @@index([userId, auctionId])
}

model Payment {
  id             String         @id @default(uuid(7)) @db.Uuid
  userId         String         @db.Uuid
  user           User           @relation(fields: [userId], references: [id])
  purpose        PaymentPurpose
  provider       Provider
  amountSantim   Int
  currency       String         @default("ETB")
  status         PaymentStatus  @default(CREATED)
  txRef          String         @unique   // our reference sent to the provider
  providerTxId   String?        @unique   // provider's transaction id
  checkoutUrl    String?
  idempotencyKey String?        @unique
  payerPhone     String?                  // wallet number reported by the provider
  paidAt         DateTime?                // provider's timestamp, used for the close cut-off
  expiresAt      DateTime
  failureReason  String?
  createdAt      DateTime       @default(now())
  updatedAt      DateTime       @updatedAt
  bids           Bid[]
  order          Order?
  events         PaymentEvent[]
  @@index([status, expiresAt])
}

model PaymentEvent {            // every webhook / verify response, for audits
  id        String   @id @default(uuid(7)) @db.Uuid
  paymentId String   @db.Uuid
  payment   Payment  @relation(fields: [paymentId], references: [id])
  source    String              // WEBHOOK | VERIFY | RETURN | ADMIN
  payload   Json
  createdAt DateTime @default(now())
}

model AuctionResult {
  auctionId           String   @id @db.Uuid
  auction             Auction  @relation(fields: [auctionId], references: [id])
  winningBidId        String?  @db.Uuid
  winnerUserId        String?  @db.Uuid
  winningAmountSantim Int?
  fallbackRank        Int      @default(0)  // 0 = original winner, 1 = first fallback...
  totalConfirmedBids  Int
  totalParticipants   Int
  uniqueAmountCount   Int
  bidSetHash          String                // SHA-256 of the sorted confirmed bid list
  algorithmVersion    String                // e.g. "lub-v1"
  computedAt          DateTime
  publishedAt         DateTime?
}

model Order {
  id                String      @id @default(uuid(7)) @db.Uuid
  auctionId         String      @db.Uuid
  auction           Auction     @relation(fields: [auctionId], references: [id])
  userId            String      @db.Uuid
  user              User        @relation(fields: [userId], references: [id])
  bidId             String      @unique @db.Uuid
  itemSantim        Int
  deliveryFeeSantim Int
  totalSantim       Int
  status            OrderStatus @default(AWAITING_PAYMENT)
  dueAt             DateTime                 // results + 48h
  paymentId         String?     @unique @db.Uuid
  payment           Payment?    @relation(fields: [paymentId], references: [id])
  recipientName     String?
  recipientPhone    String?
  city              String?
  subCity           String?
  addressLine       String?
  deliveryNote      String?
  trackingNote      String?
  createdAt         DateTime    @default(now())
  updatedAt         DateTime    @updatedAt
}

model SpendingLimit {
  id                 String      @id @default(uuid(7)) @db.Uuid
  userId             String      @db.Uuid
  user               User        @relation(fields: [userId], references: [id])
  period             LimitPeriod
  amountSantim       Int
  pendingSantim      Int?                    // requested increase
  pendingEffectiveAt DateTime?               // now + 24h
  updatedAt          DateTime    @updatedAt
  @@unique([userId, period])
}

model SelfExclusion {
  id        String        @id @default(uuid(7)) @db.Uuid
  userId    String        @db.Uuid
  user      User          @relation(fields: [userId], references: [id])
  type      ExclusionType
  startsAt  DateTime      @default(now())
  endsAt    DateTime?                        // null = indefinite
  createdAt DateTime      @default(now())
  @@index([userId, endsAt])
}

model Notification {
  id        String    @id @default(uuid(7)) @db.Uuid
  userId    String    @db.Uuid
  user      User      @relation(fields: [userId], references: [id])
  channel   String                           // SMS | IN_APP
  template  String                           // e.g. BID_CONFIRMED, YOU_WON
  data      Json
  status    String    @default("QUEUED")     // QUEUED | SENT | FAILED
  readAt    DateTime?
  sentAt    DateTime?
  createdAt DateTime  @default(now())
  @@index([userId, createdAt])
}

// ---------- Shared-hosting replacements for Redis ----------

model AuctionAmount {           // live count per amount (B8)
  auctionId      String @db.Uuid
  amountSantim   Int
  confirmedCount Int    @default(0)
  @@id([auctionId, amountSantim])
  @@index([auctionId, confirmedCount, amountSantim])
}

model AuctionStats {            // live totals per auction (B8)
  auctionId          String   @id @db.Uuid
  totalConfirmedBids Int      @default(0)
  participantCount   Int      @default(0)
  version            Int      @default(0)    // +1 on every change; used as the ETag
  updatedAt          DateTime @updatedAt
}

enum JobStatus { PENDING RUNNING DONE FAILED }

model Job {                     // job queue run by cron (B14)
  id          String    @id @default(uuid(7)) @db.Uuid
  type        String                          // e.g. auction.close, payment.expire
  payload     Json
  runAt       DateTime
  status      JobStatus @default(PENDING)
  attempts    Int       @default(0)
  maxAttempts Int       @default(5)
  lastError   String?
  lockedAt    DateTime?
  uniqueKey   String?   @unique               // e.g. "auction.close:<auctionId>"
  createdAt   DateTime  @default(now())
  updatedAt   DateTime  @updatedAt
  @@index([status, runAt])
}

model RateLimit {               // fixed-window counters (B2, B13)
  key         String   @id                    // e.g. "otp:phone:+251911234567"
  windowStart DateTime
  count       Int
  expiresAt   DateTime
  @@index([expiresAt])
}

model FraudFlag {               // B13
  id           String    @id @default(uuid(7)) @db.Uuid
  userId       String    @db.Uuid
  signal       String
  severity     String                         // LOW | MEDIUM | HIGH
  details      Json
  reviewedAt   DateTime?
  reviewedById String?   @db.Uuid
  outcome      String?                        // CLEARED | CONFIRMED
  createdAt    DateTime  @default(now())
  @@index([userId, reviewedAt])
}

model SystemState {             // cron heartbeat and last runs of recurring tasks
  key       String   @id                      // e.g. "cron.heartbeat"
  value     Json
  updatedAt DateTime @updatedAt
}

model AuditLog {
  id         String   @id @default(uuid(7)) @db.Uuid
  actorId    String?  @db.Uuid                // null = system
  action     String                           // e.g. AUCTION_PUBLISHED, USER_SUSPENDED
  entityType String
  entityId   String
  before     Json?
  after      Json?
  ip         String?
  createdAt  DateTime @default(now())
  @@index([entityType, entityId])
}
```

### Raw SQL added to the first migration

```sql
-- A user can hold each amount once per auction while the bid is live
CREATE UNIQUE INDEX bid_user_amount_live
  ON "Bid" ("auctionId", "userId", "amountSantim")
  WHERE status IN ('PENDING_PAYMENT', 'CONFIRMED');

ALTER TABLE "Auction" ADD CONSTRAINT auction_bid_range
  CHECK ("minBidSantim" >= 1 AND "maxBidSantim" > "minBidSantim" AND "bidStepSantim" >= 1);
ALTER TABLE "Auction" ADD CONSTRAINT auction_times
  CHECK ("startsAt" < "closesAt" AND "closesAt" < "resultsAt");
ALTER TABLE "Bid" ADD CONSTRAINT bid_amount_positive CHECK ("amountSantim" >= 1);
ALTER TABLE "Payment" ADD CONSTRAINT payment_amount_positive CHECK ("amountSantim" >= 1);

-- Audit log is append-only. On shared hosting the app's database user owns the tables,
-- so permissions cannot stop it; a trigger does.
CREATE FUNCTION audit_log_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_log_no_change
  BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
```

## B1 — Project setup, config and health check

**Goal.** A running NestJS API on PostgreSQL with the full database schema, typed config,
error handling, a health check, and a cron entry point, all able to run as a cPanel Node.js
app.

**Depends on.** Nothing.

### Build

1. pnpm monorepo with Turborepo: `apps/api`, `packages/shared`. Root scripts `dev`,
   `build`, `lint`, `test`, `typecheck`.
2. **Local development** without Docker: PostgreSQL 16 installed locally, databases
   `lub_dev` and `lub_test`. `pnpm dev` runs the API with hot reload on port 4000.
3. NestJS app with the folder layout from the Conventions section.
4. `config/env.schema.ts`: validate env with Zod at startup and exit with a clear message
   if anything is missing. Load `.env` with dotenv (cPanel's Node.js app page can also set
   env variables; both must work).
5. `infra/`: `PrismaService` using `@prisma/adapter-pg` with a small pool (`max: 5`),
   `StorageService` with two drivers: `r2` (S3 client, presigned uploads) and `local`
   (writes to `UPLOAD_DIR`, served from `UPLOAD_PUBLIC_URL`).
6. The full Prisma schema plus the raw SQL from the Database schema section in the first
   migration. A `seed.ts` that creates one admin, two users and three auctions (upcoming,
   open, closed).
7. `common/`: global exception filter producing the error format, `ValidationPipe`,
   request-ID middleware, `Clock` service, `money.ts` re-exported from `packages/shared`.
8. `main.ts` listens on `process.env.PORT` and calls `app.enableShutdownHooks()`. Set
   trust proxy so client IPs come from `X-Forwarded-For`.
9. `cron.ts`: a second entry point that boots a Nest application context without HTTP and
   calls `JobRunner.runOnce()` (B14). In B1 it only writes the heartbeat and exits.
10. `GET /api/v1/health` (checks the database and the cron heartbeat) and
    `GET /api/v1/time` (returns `{ "now": "<UTC ISO>" }` for countdown sync).
11. Swagger at `/api/docs` (off in production unless `SWAGGER_ENABLED=true`), and the
    OpenAPI JSON written to `packages/shared/openapi.json` by `pnpm --filter api openapi`.
12. Security middleware: `helmet`, CORS allow-list from `CORS_ORIGINS`, cookie parser,
    body size limit 100 KB.

### Environment variables

| Variable | Example | Notes |
|---|---|---|
| `NODE_ENV` | development | `production` on cPanel |
| `PORT` | 4000 | Set by Passenger in production |
| `DATABASE_URL` | postgresql://user:pass@localhost:5432/lub_dev | cPanel prefixes names with the account name |
| `DATABASE_POOL_MAX` | 5 | Keep low on shared hosting |
| `APP_URL` | http://localhost:3000 | Frontend URL, used in payment return links |
| `API_URL` | http://localhost:4000 | Public API URL, used in webhook URLs |
| `CORS_ORIGINS` | http://localhost:3000 | Comma-separated |
| `COOKIE_DOMAIN` | localhost | In production the parent domain, e.g. `.example.et` |
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | 64 random bytes | |
| `ACCESS_TOKEN_TTL` / `REFRESH_TOKEN_TTL` | 15m / 30d | |
| `OTP_TTL_SECONDS` | 300 | |
| `SETTLEMENT_WINDOW_MINUTES` | 15 | Minimum gap between `closesAt` and `resultsAt` |
| `WINNER_PAYMENT_HOURS` | 48 | |
| `WINNER_FALLBACK_MAX` | 2 | 0 turns the fallback off |
| `CRON_MAX_SECONDS` | 50 | How long one cron run may keep working |
| `PAYMENT_PROVIDERS` | MOCK | Enabled providers, e.g. `CHAPA,MOCK` |
| `CHAPA_SECRET_KEY` / `CHAPA_WEBHOOK_SECRET` | | B5 |
| `SMS_PROVIDER` / `SMS_API_KEY` / `SMS_SENDER_ID` | console | B2, B11 |
| `STORAGE_DRIVER` | local | `local` or `r2` |
| `UPLOAD_DIR` / `UPLOAD_PUBLIC_URL` | /home/USER/api-uploads / https://api.example.et/uploads | For `local` |
| `S3_ENDPOINT` / `S3_BUCKET` / `S3_ACCESS_KEY` / `S3_SECRET_KEY` / `S3_PUBLIC_URL` | | For `r2` |
| `LOG_DIR` | ./logs | |
| `TERMS_VERSION` | 2026-12-01 | Current terms users must accept |
| `BID_CUTOFF_SECONDS` | 60 | B6 |

### Acceptance criteria

- [ ] `pnpm dev` starts the API against local Postgres; `GET /api/v1/health` returns 200
      `{"status":"ok","db":"up","cron":"stale"}` until cron has run once.
- [ ] `node dist/cron.js` writes the heartbeat and exits within 5 seconds; health then
      reports `"cron":"up"`.
- [ ] Starting without `DATABASE_URL` exits with a readable error.
- [ ] `pnpm prisma migrate dev` applies cleanly; the partial unique index, check
      constraints and audit trigger exist.
- [ ] Seed runs twice without errors (idempotent).
- [ ] An unknown route returns 404 in the error format with `code: "NOT_FOUND"`.
- [ ] A body with an unknown field returns 400 `VALIDATION_FAILED`.
- [ ] `packages/shared/money.ts` has tests: `parseEtb("1.37") = 137`,
      `parseEtb("1.375")` throws, `formatEtb(5) = "0.05"`.

## B2 — Account creation and authentication

**Goal.** Users register with an Ethiopian phone number verified by SMS code, then log in
with phone and password. Sessions use a short access token and a rotating refresh token,
both in httpOnly cookies.

**Depends on.** B1.

### Registration flow

1. `POST /auth/otp/request` with `{ "phone": "0911234567", "purpose": "REGISTER" }`. The
   API normalises the phone, creates an OTP and sends it by SMS. It always answers 200
   `{ "resendAfterSeconds": 60 }`. If the phone already has an account, the SMS says "You
   already have an account, please log in" instead of a code, so the API never reveals
   which numbers are registered.
2. `POST /auth/register` with
   `{ phone, code, fullName, password, dateOfBirth, language, acceptTerms: true, confirmAdult: true }`.
   The API checks the OTP, checks the age, creates the user with `phoneVerifiedAt = now`,
   records `termsVersion`, starts a session and returns 201 `{ user }` with cookies set.

### Login and session flow

- `POST /auth/login` with `{ phone, password }` → 200 `{ user }` and cookies. Wrong phone
  or password both return 401 `INVALID_CREDENTIALS`.
- `POST /auth/refresh` (reads the refresh cookie) → new access and refresh tokens. The old
  refresh token stops working.
- `POST /auth/logout` → revokes the current session and clears cookies.
  `POST /auth/logout-all` revokes every session of the user.
- `POST /auth/otp/request` with `purpose: "RESET_PASSWORD"`, then
  `POST /auth/password/reset` with `{ phone, code, newPassword }` → sets the new password
  and revokes all sessions.

### Rules

- **Phone format.** Accept `09…`, `07…`, `9…`, `2519…`, `+2519…` (and the same for 7).
  Store E.164 matching `^\+251[79]\d{8}$`. Anything else is 400 `VALIDATION_FAILED`.
- **OTP.** 6 digits from `crypto.randomInt`. Store only an HMAC-SHA256 hash. Valid for 5
  minutes, 5 wrong attempts allowed, then it is dead. Only the newest code for a phone and
  purpose works.
- **OTP throttling (RateLimit table).** One request per 60 seconds per phone, 5 per hour
  per phone, 20 per hour per IP. Over the limit is 429 `OTP_RATE_LIMITED` with
  `details.retryAfterSeconds`.
- **Age.** Compute age from `dateOfBirth` on today's date in Africa/Addis_Ababa. Under 18
  is 400 `UNDER_AGE`. `acceptTerms` and `confirmAdult` must both be `true`.
- **Password.** At least 8 characters, at least one letter and one digit, not in a bundled
  list of the 10,000 most common passwords. Hash with Argon2id.
- **Login lockout.** After 5 failed logins for a phone within 15 minutes, block that phone
  for 15 minutes (429 `LOGIN_LOCKED`).
- **Access token.** JWT signed with `JWT_ACCESS_SECRET`, claims `{ sub, role, sid }`,
  valid 15 minutes.
- **Refresh token.** 32 random bytes, stored only as a SHA-256 hash in `Session`, valid 30
  days, rotated on every refresh. If a token that was already rotated is used again, revoke
  the whole session family.

| Cookie | httpOnly | Path | Max age | Purpose |
|---|---|---|---|---|
| `access_token` | Yes | `/` | 15 min | Auth for API calls |
| `refresh_token` | Yes | `/api/v1/auth` | 30 days | Only sent to refresh and logout |
| `csrf_token` | No | `/` | 30 days | Read by the frontend and echoed in `X-CSRF-Token` |

All cookies are `Secure` (except local dev), `SameSite=Lax`, `Domain=COOKIE_DOMAIN`.

- **CSRF.** Every non-GET request authenticated by cookie must send `X-CSRF-Token` equal to
  the `csrf_token` cookie, or get 403 `CSRF_FAILED`. Payment webhooks are exempt.
- **Mobile apps later.** `Authorization: Bearer <access>` is also accepted; the CSRF check
  is skipped for bearer requests.
- **Guards.** `JwtAuthGuard` (global, opt out with `@Public()`), `RolesGuard`, and
  `VerifiedPhoneGuard` for bidding routes.
- **SMS.** An `SmsProvider` interface `send(phone, text)`. In B2 build only
  `ConsoleSmsProvider`, which prints to the log in development and keeps the last message
  per phone for `GET /api/v1/dev/last-sms?phone=` (the route does not exist in production).
  Messages use the user's language (Amharic or English templates).

### Acceptance criteria

- [ ] Register with `0911234567` stores `+251911234567`.
- [ ] Requesting an OTP twice within 60 seconds returns 429.
- [ ] A wrong code 5 times kills the code; the right code afterwards fails.
- [ ] A user born 17 years and 364 days ago gets `UNDER_AGE`.
- [ ] Registering an existing phone sends the "please log in" SMS and register returns 409
      `PHONE_TAKEN`.
- [ ] Login sets three cookies with the flags above.
- [ ] Refresh returns new tokens; reusing the old refresh token revokes the family and
      returns 401.
- [ ] A POST without `X-CSRF-Token` returns 403 `CSRF_FAILED`.
- [ ] Password reset revokes all existing sessions.
- [ ] No OTP code or password appears in logs outside development.

## B3 — User profile, age and account status

**Goal.** Users can see and edit their profile, change password and phone, and close their
account. One shared check decides whether a user may bid right now.

**Depends on.** B2.

### Build

- `GET /me` → `{ id, phone, fullName, language, role, status, phoneVerified, createdAt, canBid, canBidReason }`.
- `PATCH /me` → change `fullName` (2 to 80 characters) and `language` (`am` or `en`). Phone
  and date of birth cannot be edited here.
- `POST /me/password` with `{ currentPassword, newPassword }` → revokes all other sessions.
- `POST /me/phone/start` with `{ newPhone }` sends an OTP (`CHANGE_PHONE`) to the new
  number; `POST /me/phone/confirm` with `{ newPhone, code, password }` switches it.
- `POST /me/close` with `{ password }` → status `CLOSED`, sessions revoked. Blocked while
  the user has a pending winner order. Bid and payment history stays; personal fields are
  kept for the legal retention period, then anonymised by a job.
- `POST /me/terms/accept` → records the current `TERMS_VERSION`. If the user's accepted
  version is older, `canBid` is false with reason `TERMS_UPDATE_REQUIRED`.
- `EligibilityService.canBid(userId)` returns `{ ok, reason }`, checking in this order:
  status `ACTIVE`, phone verified, terms up to date, not on a break or self-excluded (B10).
  B6 calls it before every bid.

### Acceptance criteria

- [ ] `GET /me` never returns `passwordHash` or `dateOfBirth`.
- [ ] Changing the phone to a number already in use returns 409 `PHONE_TAKEN`.
- [ ] Closing an account with a pending winner order returns 409 `ORDER_PENDING`.
- [ ] After `TERMS_VERSION` changes, `canBid` is false until the user accepts.

## B4 — Auction management and lifecycle

**Goal.** Admins create and publish auctions. Each auction then moves through its states
automatically at `startsAt`, `closesAt` and `resultsAt`, and the public can list and view
auctions.

**Depends on.** B1, B2.

### Lifecycle

| From | To | Trigger | Side effects |
|---|---|---|---|
| `DRAFT` | `SCHEDULED` | Admin publishes | Schedule open, close and result jobs |
| `SCHEDULED` | `OPEN` | Job at `startsAt` | Broadcast `auction:opened` |
| `OPEN` | `CLOSED` | Job at `closesAt` | No new bids or payments; broadcast `auction:closed` |
| `CLOSED` | `RESULTED` or `NO_WINNER` | Job at `resultsAt` (B7) | Result saved; winner order created; notifications |
| `RESULTED` | `COMPLETED` | Order delivered (B9) | |
| `RESULTED` | `UNCLAIMED` | No winner paid after all fallbacks (B9) | |
| `DRAFT`, `SCHEDULED`, `OPEN` | `CANCELLED` | Admin, with a reason | If it was `OPEN`, every paid entry fee is refunded |

### Build

- **Admin endpoints** (role `ADMIN`):
  - `POST /admin/auctions` creates a `DRAFT`. `PATCH /admin/auctions/:id` edits it.
  - `POST /admin/auctions/:id/publish` validates and moves it to `SCHEDULED`.
  - `POST /admin/auctions/:id/cancel` with `{ reason }`.
  - `POST /admin/uploads/presign` with `{ contentType, size }` returns a presigned S3 PUT
    URL and a storage key. Images only (JPEG, PNG, WebP), up to 5 MB.
- **Publish checks:** both titles and descriptions filled; at least one image;
  `minBidSantim < maxBidSantim`; `(maxBid − minBid) / bidStep` is a whole number and at
  least 100 possible amounts; `entryFeeSantim >= 100`; `startsAt >= now + 5 min`;
  `closesAt >= startsAt + 1 h`; `resultsAt >= closesAt + SETTLEMENT_WINDOW_MINUTES`.
- **Edit rules:** `DRAFT` edits anything. `SCHEDULED` edits anything until `startsAt`.
  `OPEN` may change only text, images, `featured`, and push `closesAt` and `resultsAt`
  later (never earlier). Fees, bid range, step and `maxBidsPerUser` are frozen once open.
  Every edit after publish writes an `AuditLog` entry.
- **Scheduling:** on publish, enqueue jobs (B14) `auction.open`, `auction.close` and
  `auction.result` with `uniqueKey = "<type>:<auctionId>"`. Rescheduling moves their
  `runAt`. The recurring sweeper (every cron run) also applies any transition whose time
  has passed but whose job was lost.
- **Transitions** use conditional updates:
  `UPDATE "Auction" SET status='CLOSED' WHERE id=$1 AND status='OPEN' AND "closesAt" <= now()`.
  Zero rows updated means another worker already did it; the job exits quietly.
- **Public endpoints** (no login needed):
  - `GET /auctions?tab=live|upcoming|ended&featured=true&cursor=&limit=20`. Live = `OPEN`,
    sorted by `closesAt` ascending. Upcoming = `SCHEDULED`, by `startsAt`. Ended =
    `CLOSED`, `RESULTED`, `NO_WINNER`, `COMPLETED`, `UNCLAIMED`, by `closesAt` descending.
    `DRAFT` never appears; `CANCELLED` appears only on its own detail URL.
  - `GET /auctions/:slug` returns the full auction, including both languages, image URLs,
    fees, range, times, status, and `serverTime`.
  - Each list item: `id, slug, titleAm, titleEn, coverImageUrl, retailValueSantim,
    entryFeeSantim, deliveryFeeSantim, minBidSantim, maxBidSantim, startsAt, closesAt,
    resultsAt, status, featured, participantCount`.
- **Caching.** Public list responses are cached in process memory for 10 seconds and send
  `Cache-Control: public, max-age=10`.

### Acceptance criteria

- [ ] Publishing with `resultsAt` only 5 minutes after `closesAt` returns 400 and names the field.
- [ ] With the clock moved past `startsAt`, the auction becomes `OPEN` within a minute,
      even if its job was deleted (sweeper test).
- [ ] Two workers running the close job at the same time produce one transition and one audit entry.
- [ ] Changing `entryFeeSantim` on an `OPEN` auction returns 409 `AUCTION_FROZEN_FIELD`.
- [ ] Moving `closesAt` earlier on an `OPEN` auction is refused.
- [ ] `DRAFT` auctions never appear in public lists.
- [ ] Cancelling an `OPEN` auction queues a refund for every `PAID` entry fee.

## B5 — Payments: entry fees with Telebirr and CBE Birr

**Goal.** A provider-independent payment module that creates a checkout, learns reliably
whether it was paid, and tells the bids module. The webhook only ever triggers a verify
call; the payment is believed only after the provider's verify API confirms it.

**Depends on.** B1, B2. B6 is the first caller.

### Provider interface

```ts
// modules/payments/providers/payment-provider.ts
export interface PaymentProvider {
  readonly code: 'MOCK' | 'CHAPA' | 'TELEBIRR' | 'CBE_BIRR';
  createCheckout(input: {
    txRef: string; amountSantim: number; phone: string; fullName: string;
    description: string; returnUrl: string; callbackUrl: string;
    method?: 'telebirr' | 'cbebirr' | 'mpesa' | 'ebirr';
  }): Promise<{ checkoutUrl: string; providerTxId?: string }>;
  verify(txRef: string): Promise<{
    status: 'PAID' | 'PENDING' | 'FAILED';
    amountSantim?: number; providerTxId?: string; paidAt?: Date; payerPhone?: string;
  }>;
  extractWebhookTxRef(headers: Record<string, string>, rawBody: Buffer): string; // throws if signature is bad
  refund?(input: { txRef: string; amountSantim: number; reason: string }): Promise<{ refundRef: string }>;
}
```

Build `MockProvider` and `ChapaProvider` now. Direct `TelebirrProvider` and
`CbeBirrProvider` can be added later behind the same interface.

### Payment flow

1. **Create.** B6 calls `PaymentsService.createEntryFeePayment(user, auction, bids, method)`.
   In one transaction it inserts a `Payment` (`CREATED`, `txRef = "LUB-" + ulid`) and the
   `PENDING_PAYMENT` bids. After commit it calls `provider.createCheckout`, saves
   `checkoutUrl` and sets `PENDING`. If the provider call fails, the payment becomes
   `FAILED`, its bids `EXPIRED`, and the API returns 502 `PAYMENT_PROVIDER_ERROR`.
2. **Expiry.** `expiresAt = min(now + 15 min, auction.closesAt)`. A delayed job
   `payment.expire` runs at `expiresAt`. It calls `verify` first and only marks the payment
   and its bids `EXPIRED` if the provider says it is not paid.
3. **Webhook.** `POST /payments/webhooks/:provider` reads the raw body, checks the
   signature (Chapa: HMAC-SHA256 with `CHAPA_WEBHOOK_SECRET`), saves a `PaymentEvent`, then
   calls `verify(txRef)` and `applyVerifiedStatus`. It answers 200 quickly, even for
   payments it already handled.
4. **Return.** `GET /payments/return/:provider?tx_ref=` runs the same verify, then redirects
   (302) to `APP_URL/<lang>/payment/result?paymentId=<id>`.
5. **Polling.** `GET /payments/:id` (owner only) returns
   `{ id, status, amountSantim, provider, checkoutUrl, expiresAt, bids: [{ id, amountSantim, status }] }`.
6. **Reconciliation.** Every 5 minutes, a job verifies every `PENDING` payment older than 2
   minutes. This catches lost webhooks.

### `applyVerifiedStatus` rules

The only place where a payment becomes `PAID`, and it must be idempotent.

1. Lock the payment row (`SELECT … FOR UPDATE`). If it is already final (`PAID`, `FAILED`,
   `EXPIRED`, `REFUNDED`), apply nothing new, except that an `EXPIRED` payment the provider
   now reports `PAID` goes to step 4 as late.
2. If `verified.amountSantim` differs from `payment.amountSantim`, mark `FAILED` with
   `failureReason = "AMOUNT_MISMATCH"` and alert admins. Never confirm bids.
3. Set `PAID`, `providerTxId`, `payerPhone`, and `paidAt` = the provider's timestamp (or our
   receive time if the provider gives none).
4. For an `ENTRY_FEE` payment, load the auction:
   - `paidAt <= closesAt` and the auction is `OPEN` or `CLOSED` (not yet resulted): bids
     become `CONFIRMED`, `confirmedAt = paidAt`.
   - Otherwise: bids become `LATE`, the payment `REFUND_PENDING`, and a `payment.refund`
     job is queued.
5. After commit, publish an internal event `bids.confirmed` (B11 notifications; the B8
   counters are already updated inside the transaction) or `bids.late`.

### Refunds

`payment.refund` calls `provider.refund` if the provider has one, then sets `REFUNDED`. If
the provider has no refund API, the payment stays `REFUND_PENDING` and shows in the admin
refunds queue, where an admin records the manual refund reference (B12).

### Mock provider (development and tests)

`checkoutUrl = API_URL/api/v1/mock-pay/<txRef>`: a plain HTML page with **Pay** and **Fail**
buttons that fakes the provider webhook. Registered only when `NODE_ENV !== "production"`.
Tests can also call `MockProvider.setResult(txRef, {...})` directly.

### Acceptance criteria

- [ ] The same webhook delivered 3 times confirms the bids once and sends one notification.
- [ ] A webhook with a bad signature returns 401 and changes nothing.
- [ ] A webhook saying "paid" while verify says "pending" changes nothing.
- [ ] An amount mismatch marks the payment `FAILED` and leaves bids unconfirmed.
- [ ] A payment whose `paidAt` is 1 second after `closesAt` makes the bids `LATE` and queues a refund.
- [ ] When the expiry job runs and the provider says paid, the bids are confirmed, not expired.
- [ ] With webhooks switched off, the reconciliation job still confirms a paid payment within 5 minutes.
- [ ] The mock-pay route returns 404 in production.

## B6 — Bid placement

**Goal.** A verified user picks one or more amounts, pays the total entry fee in one
checkout, and gets bids that become `CONFIRMED` once payment is verified. A bid never
counts until its payment is confirmed.

**Depends on.** B3, B4, B5.

### Endpoint

`POST /auctions/:id/bids` with header `Idempotency-Key: <uuid>`

```json
{ "amountsSantim": [137, 250, 1005], "method": "telebirr" }
```

Response 201:

```json
{
  "paymentId": "0193…",
  "checkoutUrl": "https://checkout.chapa.co/…",
  "expiresAt": "2026-12-20T09:15:00Z",
  "totalSantim": 30000,
  "bids": [
    { "id": "0193…a", "amountSantim": 137,  "status": "PENDING_PAYMENT" },
    { "id": "0193…b", "amountSantim": 250,  "status": "PENDING_PAYMENT" },
    { "id": "0193…c", "amountSantim": 1005, "status": "PENDING_PAYMENT" }
  ]
}
```

### Checks, in this order

1. Logged in and `EligibilityService.canBid` is ok (B3, B10). Otherwise 403 with the reason code.
2. Auction is `OPEN` and `now < closesAt − BID_CUTOFF_SECONDS` (default 60). Otherwise 409
   `AUCTION_NOT_OPEN`.
3. `amountsSantim` has 1 to 20 items, all integers, no repeats inside the request.
4. Every amount satisfies `minBid <= a <= maxBid` and `(a − minBid) % bidStep == 0`.
   Otherwise 400 `BID_OUT_OF_RANGE` or `BID_INVALID_STEP`, with the bad amounts in
   `details.amounts`.
5. None of the amounts is already a live bid (`PENDING_PAYMENT` or `CONFIRMED`) of this user
   in this auction. Otherwise 409 `BID_DUPLICATE_AMOUNT` with `details.amounts`.
6. If `maxBidsPerUser` is set, the user's live bids plus the new ones do not exceed it (409
   `BID_LIMIT_REACHED`).
7. The total `amountsSantim.length × entryFeeSantim` fits within the user's spending limits
   (B10), counting `PAID` and `PENDING` entry-fee payments in each period (409
   `SPENDING_LIMIT_EXCEEDED`, with `details.period` and `details.remainingSantim`).
8. The user has fewer than 3 `PENDING` entry-fee payments in this auction (409
   `TOO_MANY_PENDING_PAYMENTS`).

Then call `PaymentsService.createEntryFeePayment` (B5). If two requests race on the same
amount, the partial unique index rejects one; map the Postgres error 23505 to 409
`BID_DUPLICATE_AMOUNT`.

### Other endpoints

- `GET /auctions/:id/my-bids` → the caller's bids in this auction, sorted by amount, each
  with `status` and, from B8 on, `feedback`.
- `GET /me/bids?tab=active|past&cursor=` → the caller's bids grouped by auction, with the
  auction's title, status and `closesAt`.
- `POST /payments/:id/cancel` → if the payment is `PENDING` and verify says it is unpaid,
  mark it and its bids `EXPIRED` so the user can pick those amounts again.

### Rules

- Pending bids never count toward uniqueness. Only `CONFIRMED` bids count.
- Other users' amounts are never returned by any endpoint before the auction is resulted.
- A user can repeat an amount only after the earlier bid with that amount is `EXPIRED` or `LATE`.

### Acceptance criteria

- [ ] Amounts 136 and 137 with `minBid 100`, `step 1` pass; with `step 5`, 137 fails with `BID_INVALID_STEP`.
- [ ] Bidding 137 twice in two parallel requests creates exactly one live bid.
- [ ] After the payment expires, the same user can bid 137 again.
- [ ] Two different users can both hold 137 (it is simply not unique).
- [ ] 59 seconds before close, a new bid returns `AUCTION_NOT_OPEN`.
- [ ] A user on a break gets 403 `SELF_EXCLUDED`.
- [ ] The same `Idempotency-Key` sent twice returns the same `paymentId` and creates one payment.

## B7 — Winning logic engine

**Goal.** At `resultsAt`, settle every open payment, then pick the winner as the lowest
amount with exactly one confirmed bid. Save a result anyone can check, and do it exactly
once, the same way every time.

**Depends on.** B4, B5, B6.

### The rule

Take every `CONFIRMED` bid of the auction whose payment was confirmed at or before
`closesAt`. Count how many bids share each amount. Amounts with a count of exactly 1 are
unique. The winner is the bidder of the smallest unique amount. If there is no unique
amount, there is no winner.

Uniqueness is always computed over all confirmed bids, including bids of users who are
later disqualified. A disqualified user only loses the right to win: the next lowest unique
amount from an eligible user wins instead.

### Pure function (`modules/results/compute-result.ts`)

```ts
export type ConfirmedBid = { id: string; userId: string; amountSantim: number };

export function computeResult(bids: ConfirmedBid[], ineligibleUserIds: Set<string>) {
  const counts = new Map<number, number>();
  for (const b of bids) counts.set(b.amountSantim, (counts.get(b.amountSantim) ?? 0) + 1);

  const unique = bids
    .filter((b) => counts.get(b.amountSantim) === 1)
    .sort((a, b) => a.amountSantim - b.amountSantim);

  const ranked = unique.filter((b) => !ineligibleUserIds.has(b.userId)); // [0] = winner, [1] = 1st fallback…

  return {
    winner: ranked[0] ?? null,
    ranked,
    uniqueAmountCount: unique.length,
    totalConfirmedBids: bids.length,
    totalParticipants: new Set(bids.map((b) => b.userId)).size,
  };
}
```

### SQL cross-check

```sql
SELECT "amountSantim", MIN(id::text) AS "bidId"
FROM "Bid"
WHERE "auctionId" = $1 AND status = 'CONFIRMED'
GROUP BY "amountSantim"
HAVING COUNT(*) = 1
ORDER BY "amountSantim" ASC
LIMIT 1;
```

The job compares it with the TypeScript result for the case with no ineligible users, and
aborts and alerts admins if they disagree.

### Result job (`auction.result`, runs at `resultsAt`)

1. **Lock.** Take `pg_try_advisory_xact_lock(<auction id hash>)`. Continue only if the
   auction is `CLOSED`.
2. **Settle.** For every `CREATED` or `PENDING` payment with bids in this auction, call
   `verify` and `applyVerifiedStatus` (B5). If any payment still cannot be verified, stop,
   and re-enqueue the job for 5 minutes later. After 2 hours, alert admins. A result is
   never computed while a payment is unresolved, unless an admin runs
   `POST /admin/auctions/:id/results/force` which treats unresolved payments as late.
3. **Compute.** In one `REPEATABLE READ` transaction: load the confirmed bids, load
   ineligible users (status not `ACTIVE`, or flagged by B13), run `computeResult` and the
   SQL cross-check.
4. **Hash.** `bidSetHash = sha256(lines sorted by bid id, each "<bidId>:<amountSantim>", joined by "\n")`.
5. **Save.** Insert `AuctionResult` (primary key is the auction id, so a second run fails
   harmlessly) with `algorithmVersion = "lub-v1"`, `publishedAt = now`. Set the auction to
   `RESULTED` if there is a winner, else `NO_WINNER`. If there is a winner, create the
   winner `Order` (B9) with `dueAt = now + WINNER_PAYMENT_HOURS`.
6. **Announce.** After commit: event `auction.resulted`, an SMS to the winner and an in-app
   notice to every participant (B11).

### Public results

`GET /auctions/:id/results`, available once the auction is `RESULTED` or `NO_WINNER`:

```json
{
  "status": "RESULTED",
  "winningAmountSantim": 137,
  "winner": { "displayName": "Kebede A.", "phoneMasked": "+2519****5678" },
  "totalConfirmedBids": 6,
  "totalParticipants": 5,
  "uniqueAmountCount": 2,
  "bidSetHash": "9f2c…",
  "algorithmVersion": "lub-v1",
  "computedAt": "2026-12-20T10:00:04Z",
  "distribution": [ { "amountSantim": 100, "count": 2 }, { "amountSantim": 137, "count": 1 } ]
}
```

- `distribution` lists confirmed amounts with their counts, paginated (200 at a time), never
  with user identities.
- `GET /auctions/:id/results/bids.csv` returns `bidId,amountSantim` for every confirmed bid,
  so anyone can recompute `bidSetHash` and the winner.
- After results, `GET /auctions/:id/my-bids` adds a final outcome to each bid: `WON`,
  `UNIQUE_NOT_LOWEST`, `NOT_UNIQUE`, `LATE` or `EXPIRED`.
- Admins may dry-run the computation (`POST /admin/auctions/:id/results/dry-run`) only once
  the auction is `CLOSED`.

### Edge cases

| Situation | Outcome |
|---|---|
| No confirmed bids | `NO_WINNER` |
| Every amount has 2 or more bids | `NO_WINNER` |
| Exactly one confirmed bid | That bid wins |
| One user holds several unique amounts | Only their lowest can win; the others still count for uniqueness |
| Lowest unique amount belongs to a suspended user | Skipped; the next lowest unique amount from an eligible user wins |
| Bid is `LATE`, `EXPIRED` or `REFUNDED` | Ignored completely |
| Provider unreachable at `resultsAt` | Result waits; job retries; admins alerted after 2 hours |
| Job runs twice | Second run finds the auction no longer `CLOSED` and exits |

### Acceptance criteria

- [ ] The worked example in "Product summary" gives Kebede at 137.
- [ ] Every edge case in the table has its own test.
- [ ] A property-based test (`fast-check`, 1,000 random bid sets) shows `computeResult`
      matches a brute-force version and the SQL cross-check.
- [ ] A pending payment that the provider reports as paid 10 seconds before `closesAt` is
      confirmed during settlement and counted.
- [ ] Running the job twice in parallel creates one `AuctionResult` and one `Order`.
- [ ] `bidSetHash` recomputed from `bids.csv` matches.
- [ ] Dry-run on an `OPEN` auction returns 409.

## B8 — Bid status feedback and live updates

**Goal.** While an auction is open, each user sees the live status of their own confirmed
bids, and every viewer sees live bid and participant counts. Two small Postgres tables keep
the counts, updated in the same transaction that confirms a bid. Browsers poll cheap
endpoints instead of holding WebSockets.

**Depends on.** B6, B7.

### Feedback modes (per auction, `feedbackMode`)

| Mode | What a bidder sees before close |
|---|---|
| `OWN_STATUS` (default) | For each of their confirmed bids: `LOWEST_UNIQUE`, `UNIQUE` or `NOT_UNIQUE` |
| `BLIND` | Only `CONFIRMED`. Statuses appear after results. |

In both modes, everyone sees `totalConfirmedBids` and `participantCount`. Nobody ever sees
another user's amounts before results.

### Live counters (`LiveCountersService`)

Inside the `applyVerifiedStatus` transaction (B5), for each bid that becomes `CONFIRMED`:

```sql
INSERT INTO "AuctionAmount" ("auctionId", "amountSantim", "confirmedCount")
VALUES ($1, $2, 1)
ON CONFLICT ("auctionId", "amountSantim")
DO UPDATE SET "confirmedCount" = "AuctionAmount"."confirmedCount" + 1;
```

Then add 1 to `AuctionStats.totalConfirmedBids`, add 1 to `participantCount` if this is the
user's first confirmed bid in the auction, and add 1 to `version`. A bid that later leaves
`CONFIRMED` (only through an admin action) subtracts the same way. The row lock from the
upsert serialises two confirmations of the same amount, so counts are always exact.

Lowest unique amount:

```sql
SELECT "amountSantim" FROM "AuctionAmount"
WHERE "auctionId" = $1 AND "confirmedCount" = 1
ORDER BY "amountSantim" LIMIT 1;
```

A user's statuses: join the user's confirmed bids with `AuctionAmount`. Count above 1 →
`NOT_UNIQUE`; count 1 and equal to the lowest unique amount → `LOWEST_UNIQUE`; otherwise
`UNIQUE`.

**Rebuild.** `LiveCountersService.rebuild(auctionId)` recomputes both tables from `Bid` in
one transaction. It runs from an admin button and in tests. B7 never reads these tables for
the winner; it recomputes from `Bid` and uses them only as a cross-check.

### Polling endpoints

| Endpoint | Returns | Cache | Suggested poll |
|---|---|---|---|
| `GET /auctions/:id/live` | `{ status, closesAt, resultsAt, totalConfirmedBids, participantCount, version, serverTime }` | `Cache-Control: public, max-age=5`; ETag = version + status | Every 10 s |
| `GET /auctions/:id/my-bids` | The caller's bids with `status` and `feedback` | `private, no-store`; ETag | Every 15 s |
| `GET /me/summary` | `{ unreadNotifications, pendingPayments, winnerOrder: { id, dueAt } \| null, canBid, canBidReason }` | `private`; ETag | Every 60 s |
| `GET /payments/:id` | Payment status and its bids (B5) | `no-store` | Every 2 s |

- Every endpoint answers `304 Not Modified` when the client sends a matching `If-None-Match`.
- `status` is the **effective** status: an `OPEN` auction past `closesAt` is reported as
  `CLOSED` even if cron has not updated the row yet.
- `BLIND` auctions return `feedback: null` until results.
- Put Cloudflare in front of the API with a cache rule for `/api/v1/auctions/*/live`.

### Acceptance criteria

- [ ] Confirming 137 for user A shows A `LOWEST_UNIQUE`; confirming 137 for user B makes both `NOT_UNIQUE`.
- [ ] With 100 and 150 both unique, the 150 holder sees `UNIQUE`; when 100 becomes
      duplicated, the 150 holder sees `LOWEST_UNIQUE` on the next poll.
- [ ] Fifty parallel confirmations of random amounts leave `AuctionAmount` equal to a fresh count from `Bid`.
- [ ] `rebuild` gives the same numbers as the live tables.
- [ ] A second `GET /auctions/:id/live` with the returned ETag gets 304 until another bid is confirmed.
- [ ] An `OPEN` auction one second past `closesAt` is reported as `CLOSED`.
- [ ] A `BLIND` auction returns `feedback: null` until results.

## B9 — Winner checkout and fulfilment

**Goal.** The winner enters a delivery address and pays the winning amount plus delivery
within 48 hours. If they don't, the prize passes to the next lowest unique bid, up to
`WINNER_FALLBACK_MAX` times.

**Depends on.** B5, B7.

### Build

- `GET /me/orders` and `GET /orders/:id` (owner or admin) → the order, the auction summary,
  `itemSantim`, `deliveryFeeSantim`, `totalSantim`, `dueAt`, `status`, delivery fields.
- `PUT /orders/:id/delivery` with
  `{ recipientName, recipientPhone, city, subCity, addressLine, deliveryNote? }`. Allowed
  while `AWAITING_PAYMENT` or `PAID`.
- `POST /orders/:id/pay` with `{ method }` → creates a `WINNER_ORDER` payment for
  `totalSantim` with `expiresAt = min(now + 15 min, dueAt)`, and returns
  `{ paymentId, checkoutUrl }`. It requires delivery details first (409
  `DELIVERY_DETAILS_REQUIRED`). The payment flow is the B5 one; when it becomes `PAID`, the
  order becomes `PAID`.
- Spending limits (B10) do not apply to the winner payment.
- Admin moves the order through `PREPARING` → `SHIPPED` → `DELIVERED` (B12). `DELIVERED`
  sets the auction to `COMPLETED`.
- Reminder SMS 24 hours and 2 hours before `dueAt` (B11).

### Expiry and fallback (`order.expire` job at `dueAt`)

1. Verify any `PENDING` payment on the order first. If it turns out paid, stop.
2. Mark the order `FORFEITED` and write an audit entry.
3. If `AuctionResult.fallbackRank < WINNER_FALLBACK_MAX`: run `computeResult` again with the
   forfeiting users added to the ineligible set. If a next winner exists, update
   `AuctionResult` (winner fields, `fallbackRank + 1`), create a new order with
   `dueAt = now + 48 h`, and notify that user.
4. Otherwise set the auction to `UNCLAIMED`.

Public results always show the current winner, plus `"fallbackRank": 1`.

### Notes

- For high-value prizes, staff check the winner's identity at handover against their account
  name and phone. Record only that the check happened, not the ID number.
- Payment providers may have a minimum transaction amount. If `totalSantim` is below it, the
  admin can mark the order paid manually with a note (B12).

### Acceptance criteria

- [ ] Paying without delivery details returns 409 `DELIVERY_DETAILS_REQUIRED`.
- [ ] A paid order is never forfeited, even if the webhook arrives after `dueAt` but the
      provider timestamp is before it.
- [ ] With bids 100 (A), 150 (B), 200 (C) all unique and A not paying, B becomes the winner
      with a fresh 48-hour order.
- [ ] With `WINNER_FALLBACK_MAX = 0`, a forfeit sets the auction to `UNCLAIMED`.
- [ ] Delivering the order sets the auction to `COMPLETED`.

## B10 — Responsible participation: limits, breaks and self-exclusion

**Goal.** Users can cap what they spend on entry fees per week and per month, take a break,
or exclude themselves. Lowering a limit or starting a break takes effect at once; loosening
it never does.

> **Changed 2026-12-11, after B10 shipped: there is no daily cap.** The shortest period a
> user can limit themselves over is a week. The edits in this section follow from that
> decision; see "No daily spending cap" in `docs/ROADMAP.md`.

**Depends on.** B3, B6.

### Build

- `GET /me/limits` → for each period: `amountSantim` (or null for no limit), `spentSantim`
  in the current period, `remainingSantim`, and any pending increase with
  `pendingEffectiveAt`.
- `PUT /me/limits` with `{ weekly?, monthly? }` in santim, null to remove.
  - A lower value (or a new limit where there was none) applies immediately.
  - A higher value, or removing a limit, is saved as `pendingSantim` with
    `pendingEffectiveAt = now + 24 h`. A job applies it then. A new lower value cancels any
    pending increase.
- `POST /me/break` with `{ days: 1 | 7 | 30 | 90 }` → a `BREAK` exclusion.
- `POST /me/self-exclusion` with `{ months: 6 | 12 | null, password }` → a `SELF_EXCLUSION`
  (null = indefinite). Revokes all sessions except the current one and sends a confirmation
  SMS.
- Neither a break nor a self-exclusion can be shortened or cancelled by the user. An
  indefinite self-exclusion can be lifted only by support after at least 6 months, at the
  user's written request, with an audit entry.
- **Periods** are calendar periods in Africa/Addis_Ababa: week from Monday 00:00, month
  from the 1st.
- **Spent** = the sum of `ENTRY_FEE` payments that are `PAID`, `PENDING` or `CREATED` with
  `createdAt` in the period. Refunded payments do not count.
- **While excluded:** the user can log in, view results and their history, and pay for a
  prize they already won. They cannot place bids. Marketing notifications stop.
- Expose `LimitsService.check(userId, extraSantim)` for B6.

### Acceptance criteria

- [ ] With a weekly limit of ETB 300 and an entry fee of ETB 100, a 4-amount bid fails with
      `remainingSantim: 30000`.
- [ ] Raising the weekly limit from 300 to 1,000 ETB keeps 300 in force for 24 hours.
- [ ] Lowering it from 1,000 to 200 ETB applies immediately.
- [ ] A user on a 7-day break gets 403 `SELF_EXCLUDED` on bidding but can still pay a winner order.
- [ ] A user cannot end their own self-exclusion through any endpoint.

## B11 — Notifications

**Goal.** One `NotificationsService.notify(userId, template, data, channels)` call queues
SMS and in-app messages in the user's language. A real Ethiopian SMS gateway replaces the
console provider.

**Depends on.** B2 (SMS interface), B5 to B9 (events).

### Build

- `notification.send` jobs (B14); 3 retries with backoff; a failed message is marked
  `FAILED` and never blocks bidding or payments.
- `HttpSmsProvider` for the chosen gateway, configured by `SMS_PROVIDER`, `SMS_API_KEY`,
  `SMS_SENDER_ID`. Keep `ConsoleSmsProvider` for development and tests.
- Templates in `modules/notifications/templates/{am,en}.ts` as functions that return text.
  SMS text stays under 70 characters per part when it contains Amharic.
- `GET /me/notifications?cursor=`, `POST /me/notifications/:id/read`,
  `POST /me/notifications/read-all`, `GET /me/notifications/unread-count`.
- The frontend learns about new notifications from `GET /me/summary` (B8).
- SMS quiet hours: non-urgent SMS between 22:00 and 07:00 Addis Ababa time wait until 07:00.
  OTPs and winner messages always go out.

### Templates

| Template | Channels | When |
|---|---|---|
| `OTP` | SMS | B2 |
| `ALREADY_REGISTERED` | SMS | B2 |
| `BIDS_CONFIRMED` | In-app | Payment confirmed: lists amounts |
| `BIDS_LATE_REFUND` | SMS, in-app | Payment arrived after close |
| `PAYMENT_FAILED` | In-app | Payment failed or expired |
| `AUCTION_CLOSING_SOON` | In-app | 1 hour before close, to users with bids in it |
| `RESULTS_OUT` | In-app | Results published, to all participants |
| `YOU_WON` | SMS, in-app | Winner chosen (also for a fallback winner) |
| `WINNER_REMINDER` | SMS | 24 h and 2 h before `dueAt` |
| `ORDER_FORFEITED` | SMS, in-app | Winner did not pay in time |
| `ORDER_SHIPPED` | SMS, in-app | Admin marks shipped |
| `SELF_EXCLUSION_STARTED` | SMS | B10 |
| `REFUND_COMPLETED` | SMS, in-app | Refund done |

### Acceptance criteria

- [ ] A user with `language = am` receives Amharic text.
- [ ] An SMS gateway outage does not fail the payment webhook that triggered `BIDS_CONFIRMED`.
- [ ] A `RESULTS_OUT` notice at 23:00 is in-app at once; nothing goes by SMS until 07:00.
- [ ] `unread-count` drops after `read-all`.

## B12 — Admin API and audit log

**Goal.** Staff can run the business through `/api/v1/admin`. Every staff action is logged,
and no staff member can see bid amounts while an auction is open.

**Depends on.** B4 to B11.

### Endpoints

| Area | Endpoints | Role |
|---|---|---|
| Dashboard | `GET /admin/metrics?from=&to=` → entry fee revenue, bids, new users, active auctions, pending refunds, unpaid winner orders | ADMIN |
| Auctions | B4 endpoints, plus `GET /admin/auctions?status=` | ADMIN |
| Auction bids | `GET /admin/auctions/:id/bids` (only when not `OPEN` or `SCHEDULED`) | ADMIN |
| Results | `POST /admin/auctions/:id/results/dry-run`, `POST /admin/auctions/:id/results/force` (B7) | ADMIN |
| Users | `GET /admin/users?q=`, `GET /admin/users/:id`, `PATCH /admin/users/:id/status` with `{ status, reason }` | SUPPORT reads, ADMIN writes |
| Payments | `GET /admin/payments?status=&provider=`, `GET /admin/payments/:id` with its events, `POST /admin/payments/:id/verify` | SUPPORT |
| Refunds | `GET /admin/refunds` (all `REFUND_PENDING`), `POST /admin/payments/:id/refunded` with `{ reference, note }` | ADMIN |
| Orders | `GET /admin/orders?status=`, `PATCH /admin/orders/:id` with `{ status, trackingNote }`, `POST /admin/orders/:id/mark-paid` with `{ reference, note }` | ADMIN |
<!-- B9 first shipped the status move as `POST /admin/orders/:id/status`; renamed to this
     table's path on 2026-12-11, see ROADMAP under B12 -->
| Exclusions | `POST /admin/users/:id/exclusion/lift` with `{ reason }` (B10 rules) | ADMIN |
| Audit | `GET /admin/audit-logs?entityType=&entityId=&actorId=` | ADMIN |
| Staff | `POST /admin/staff` (create SUPPORT or ADMIN), `PATCH /admin/staff/:id/role` | ADMIN |
| Jobs | `GET /admin/jobs?status=`, `POST /admin/jobs/:id/retry` (B14) | ADMIN |

### Rules

- **No live bid data for staff.** While an auction is `SCHEDULED` or `OPEN`, staff see only
  `totalConfirmedBids` and `participantCount`, never amounts or the `AuctionAmount` table.
  This also covers direct database access in production.
- **Audit everything.** Write an `AuditLog` entry with `before` and `after` for every admin
  write. Also log every read of an auction's bid list or a user's detail page.
- **Audit log is append-only.** No update or delete endpoint; the trigger enforces it.
- **Staff security.** Staff accounts need a second factor: an OTP by SMS on every staff
  login (purpose `LOGIN`). Staff sessions last 8 hours.
  <!-- added 2026-12-11: a role-guarded route re-reads the role and the session from the
       database rather than trusting the 15-minute access token, so a demotion or a
       suspension takes effect at once — see ROADMAP under B12 -->

### Acceptance criteria

- [ ] `GET /admin/auctions/:id/bids` on an `OPEN` auction returns 403 `BIDS_HIDDEN_UNTIL_CLOSE`.
- [ ] A SUPPORT user cannot change a user's status.
- [ ] Every write endpoint above creates an audit entry with the actor.
- [ ] Marking a refund done moves the payment to `REFUNDED` and notifies the user.
- [ ] Staff login without the SMS code fails.

## B13 — Security and anti-fraud

**Goal.** Add rate limits on every route and fraud signals that flag accounts for review.

**Depends on.** B2 to B12.

### Rate limits (Postgres `RateLimit` table through a custom `@nestjs/throttler` storage)

| Route group | Limit | Key |
|---|---|---|
| Default | 120 requests per minute (process memory, plus a Cloudflare rule) | IP |
<!-- B13: the default counter is per endpoint per IP, not a blanket per-IP cap. Ethiopian
     mobile networks share addresses heavily and one chatty poll must not spend a whole
     building's allowance for every other route; the blanket cap is the Cloudflare rule
     this row already names. The four named groups below are counted in the `RateLimit`
     table, each as one bucket for the whole group. See docs/ROADMAP.md, B13. -->
| `POST /auth/login` | 10 per minute | IP; plus the B2 phone lockout |
| `POST /auth/otp/request` | B2 rules | Phone and IP |
<!-- B13: left to `OtpService`, which already throttles by phone and IP and answers
     `OTP_RATE_LIMITED` with the resend countdown. A second counter over the top of it
     would only let the two disagree. The route still carries the default group. -->
| `POST /auctions/:id/bids` | 10 per minute | User |
| Webhooks | 600 per minute | Provider |
| Admin | 300 per minute | User |

Over the limit returns 429 `RATE_LIMITED` with a `Retry-After` header.

### Fraud signals

A nightly job and the bid endpoint both compute these signals. Each hit writes a
`FraudFlag`. A user with an open flag of severity HIGH becomes ineligible to win (B7) until
an admin clears it.

<!-- B13: B7 had read `outcome = 'CONFIRMED'` only. The rule is now both — an open HIGH
     flag blocks a win, and so does a confirmed flag of any severity — and a reviewer's
     `CLEARED` is the only thing that lifts it. Velocity runs on the bid endpoint;
     shared payer and coverage run on `bids.confirmed`, which is when their evidence
     changes; a payment mismatch is filed in the same transaction as the failure.
     `COVERAGE_RUN_LENGTH` and `COVERAGE_LOW_AMOUNTS` put numbers on "a run of
     consecutive low amounts", which this table leaves open. -->

| Signal | Severity | Rule |
|---|---|---|
| Shared payer | HIGH | One `payerPhone` paid entry fees for 3 or more accounts |
| Shared device | MEDIUM | One device fingerprint (`X-Device-Id`) used by 3 or more accounts in 30 days |
| Shared IP burst | LOW | 5 or more new accounts from one IP in 24 hours |
| Coordinated coverage | HIGH | Accounts linked by the signals above that together hold a run of consecutive low amounts in one auction |
| Velocity | MEDIUM | More than 50 bids in one auction within 10 minutes |
| Payment mismatch | HIGH | Any `AMOUNT_MISMATCH` from B5 |

### Security checklist

- HTTPS only, HSTS, helmet defaults, CORS allow-list.
- Secrets only in environment variables; `.env` never committed.
- Webhook signatures checked against the raw body; payloads never trusted without `verify`.
- Every query that reads user data is scoped by `userId` from the token, never from the
  request body. Tests try to read another user's payment, order and bids and expect 404.
- The `AuditLog` trigger keeps the audit log append-only.
- Daily encrypted database backups, kept 30 days, with one restore test per month.
- Dependency scanning (`pnpm audit` or Dependabot) in CI.
- Personal data encrypted at rest by the database volume; phone numbers masked in logs and
  in public results.
<!-- B13: the shared-device signal needed one column the B1 schema did not have —
     `Session.deviceHash`, the SHA-256 of `X-Device-Id`, added by
     20261212090000_session_device_hash. The sign-up address needed none: the earliest
     session of an account is its registration. See docs/ROADMAP.md, B13. -->
- Compare `GET /time` with a trusted clock at go-live and monthly.

### Acceptance criteria

- [ ] The 11th login attempt in a minute from one IP returns 429.
- [ ] Three accounts paid from the same `payerPhone` get a HIGH flag, and the flagged user is
      skipped as winner in a test auction.
- [ ] User A requesting `GET /payments/<B's payment id>` gets 404.

## B14 — Background jobs on cPanel cron

**Goal.** Every timed or deferred task runs from a `Job` table in Postgres, processed by
`node dist/cron.js` once a minute from cPanel's Cron Jobs page. Jobs are safe to run twice
and can never run at the same time as another copy of the runner.

**Depends on.** B1. Build the runner early: B4, B5, B7, B9, B10 and B11 enqueue jobs through
it. This section adds the full catalogue, monitoring and the admin job list.

### `JobsService`

- `enqueue(type, payload, { runAt = now, uniqueKey?, maxAttempts = 5 })` inserts a `PENDING`
  row. With a `uniqueKey`, it upserts: rescheduling an auction close just moves `runAt`.
- `cancel(uniqueKey)` marks a pending job `DONE` with `lastError = "cancelled"`.
- Handlers register by type: `@JobHandler('auction.close') handle(payload, ctx)`. Each
  handler re-reads state from Postgres and uses conditional updates.

### Runner (`JobRunner.runOnce()`, called by `cron.ts`)

1. Take the runner lock. If another run still holds it, exit at once.
   <!-- changed 2026-12-11: a `SystemState` lease row, not `pg_try_advisory_lock`,
        which leaks under Prisma's connection pool — see ROADMAP
        "The cron lock became a lease" -->
2. Write the heartbeat to `SystemState` (`cron.heartbeat`).
3. Reset stuck jobs: `RUNNING` with `lockedAt` older than 10 minutes go back to `PENDING`.
4. Run due recurring tasks, using `SystemState` to remember when each last ran.
5. Loop until `CRON_MAX_SECONDS` (50) have passed or nothing is due: claim up to 10 jobs with

```sql
UPDATE "Job" SET status = 'RUNNING', "lockedAt" = now(), attempts = attempts + 1
WHERE id IN (
  SELECT id FROM "Job"
  WHERE status = 'PENDING' AND "runAt" <= now()
  ORDER BY "runAt"
  LIMIT 10
  FOR UPDATE SKIP LOCKED
)
RETURNING *;
```

Run each, then mark it `DONE`. On error: if `attempts < maxAttempts`, set `PENDING` with
`runAt = now + backoff` (1, 2, 5, 10, 30 minutes), else `FAILED` and alert staff. Finally,
release the lock and exit. The process must end.

### cPanel cron line

```
* * * * * cd /home/USER/api && /home/USER/nodevenv/api/22/bin/node dist/cron.js >> logs/cron.log 2>&1
```

The env variables set on the Node.js app page are not passed to cron, so `cron.js` must load
`.env` itself.

### Job catalogue

| Job | Kind | When | Section |
|---|---|---|---|
| `auction.open` | One-off | `startsAt` | B4 |
| `auction.close` | One-off | `closesAt` | B4 |
| `auction.result` | One-off | `resultsAt`; retries every 5 min while payments are unresolved, alert after 2 h | B7 |
| `auction.closing-soon` | One-off | `closesAt − 1 h` | B11 |
| `payment.expire` | One-off | `expiresAt` | B5 |
| `payment.refund` | One-off | Right away | B5 |
| `order.reminder` | One-off | `dueAt − 24 h` and `dueAt − 2 h` | B9 |
| `order.expire` | One-off | `dueAt` | B9 |
| `notification.send` | One-off | Right away (quiet hours move `runAt`) | B11 |
| `auction.sweeper` | Recurring | Every run | B4 |
| `payment.reconcile` | Recurring | Every 5 minutes | B5 |
| `limits.apply-pending` | Recurring | Every 10 minutes | B10 |
| `cleanup` | Recurring | Daily: delete expired `RateLimit` rows, `DONE` jobs older than 30 days, used OTPs older than 7 days | B13 |
| `fraud.nightly` | Recurring | 02:00 Addis Ababa | B13 |
| `accounts.anonymise` | Recurring | Daily | B3 |
| `backup.db` | Recurring | Daily 03:00: `pg_dump` to a dated file outside `public_html`, keep 14 | B15 |

OTP SMS are sent directly in the request (B2), never through a job.

### Monitoring and admin

- `GET /api/v1/health` reports `cron: "up"` if the heartbeat is less than 3 minutes old,
  else `"stale"`.
- Admin `GET /admin/jobs?status=FAILED|PENDING|RUNNING` and `POST /admin/jobs/:id/retry`.

### Acceptance criteria

- [ ] Two `cron.js` processes started together: one works, the other exits within a second.
- [ ] Killing `cron.js` halfway through `auction.result` and running it again 10 minutes
      later produces one correct result.
- [ ] Moving an auction's `closesAt` reschedules its close job instead of adding a second one.
- [ ] A handler that always throws ends `FAILED` after 5 attempts and triggers a staff alert.
- [ ] With no cron at all for 10 minutes, bidding still stops at `closesAt` (B6 time check)
      and the public API shows the auction as closed.

## B15 — Testing and deployment on cPanel

**Goal.** A CI pipeline that blocks any merge that breaks the winning logic or payments, and
a repeatable deploy to shared cPanel hosting.

**Depends on.** All earlier sections.

### Test suite

| Level | Tool | Must cover |
|---|---|---|
| Unit | Jest | `computeResult`, money helpers, phone normalisation, limit periods, status rules |
| Property | `fast-check` | `computeResult` against brute force (B7) |
| Integration | Jest + a real test Postgres (`lub_test`) | Prisma queries, partial unique index, conditional transitions, live counter upserts, job claiming with SKIP LOCKED |
| End-to-end | Supertest | Full journey below, with the Mock provider, a frozen `Clock`, and `JobRunner.runOnce()` called directly instead of cron |
| Load | k6 against a staging copy | 30 bid requests per second and 300 polling clients for 5 minutes; p95 under 800 ms; counters correct afterwards |

**End-to-end journey test.** Admin creates and publishes an auction → 5 users register by
OTP → they place 12 bids, with 3 duplicate amounts, 1 late payment and 1 expired payment →
the clock moves to `closesAt` and then `resultsAt`, with the job runner run after each move
→ the expected winner is chosen → the winner fails to pay → the fallback winner pays → admin
delivers → the auction is `COMPLETED`.

Coverage target: 90% lines in `results/`, `payments/`, `bids/` and `jobs/`; 75% overall.

### CI (GitHub Actions)

1. Install with pnpm cache.
2. Lint, type-check.
3. Unit and property tests.
4. Integration and end-to-end tests against a `postgres:16` service container.
5. Regenerate `openapi.json` and fail if it differs from the committed one.
6. On `main`: `pnpm --filter api build`, then `pnpm deploy --filter api --prod deploy/api`.
7. Deploy.

### cPanel setup (once)

1. **Database:** cPanel → PostgreSQL Databases: create the database and a user with all
   privileges. Use `localhost` in `DATABASE_URL`.
2. **Subdomain:** `api.example.et`, document root outside `public_html`. Run AutoSSL.
3. **Node app:** "Setup Node.js App" → Create: Node 22+, mode Production, application root
   `api`, URL `api.example.et`, startup file `dist/main.js`.
4. **Cron:** add the line from B14.
5. **Uploads:** if `STORAGE_DRIVER=local`, create `/home/USER/api-uploads` and serve it at
   `/uploads`.
6. **Cloudflare:** DNS proxied, SSL mode Full (strict), cache rule for
   `/api/v1/auctions/*/live`, Bypass cache for everything else under `/api`.

### Deploy (every release, from CI over SSH)

```
rsync -az --delete --exclude .env --exclude logs deploy/api/ USER@host:~/api/
ssh USER@host 'cd ~/api && /home/USER/nodevenv/api/22/bin/npx prisma migrate deploy'
ssh USER@host 'mkdir -p ~/api/tmp && touch ~/api/tmp/restart.txt'
```

- `tmp/restart.txt` is how Passenger restarts an app.
- Migrations must work with the previous release still running (add columns first, remove
  them one release later).

### Backups and monitoring

- cPanel's own daily backup, plus the `backup.db` job (B14); copy them off the server weekly.
- Restore one backup into a test database each month.
- Free uptime monitor on `/api/v1/health`. Sentry for errors.
- Logs in `~/api/logs/`; rotate daily, keep 14 days.

### Go-live checklist

Real payment credentials tested with small real payments; webhook URLs registered with the
provider; SMS sender ID approved; `TERMS_VERSION` set; staff accounts created; Mock provider
off; one backup restored as a test; the cPanel checks ticked; the legal question answered.

### When to leave shared hosting

Move to a VPS when any of these holds for a week: CPU or memory limit warnings, more than
about 300 people polling at once, `/live` p95 above 1 second, or cron runs taking more than
50 seconds.

### Acceptance criteria

- [ ] CI fails if any test in `results/` fails or coverage drops below target.
- [ ] The end-to-end journey test passes in CI.
- [ ] A deploy from `main` reaches cPanel, runs migrations and restarts the app with no manual step.
- [ ] Restoring last night's `pg_dump` into an empty database gives a working staging copy.

## API endpoint reference

All paths start with `/api/v1`. Auth: **Public** = no login; **User** = logged in;
**Verified** = logged in and eligible to bid; **Owner** = only the user who owns the
resource; **Staff** = SUPPORT or ADMIN.

| Method | Path | Auth | Section |
|---|---|---|---|
| GET | `/health`, `/time` | Public | B1, B14 |
| POST | `/auth/otp/request` | Public | B2 |
| POST | `/auth/register` | Public | B2 |
| POST | `/auth/login` | Public | B2 |
| POST | `/auth/refresh` | Public (refresh cookie) | B2 |
| POST | `/auth/logout`, `/auth/logout-all` | User | B2 |
| POST | `/auth/password/reset` | Public | B2 |
| GET, PATCH | `/me` | User | B3 |
| POST | `/me/password`, `/me/phone/start`, `/me/phone/confirm`, `/me/close`, `/me/terms/accept` | User | B3 |
| GET | `/auctions` | Public | B4 |
| GET | `/auctions/:slug` | Public | B4 |
| POST | `/auctions/:id/bids` | Verified | B6 |
| GET | `/auctions/:id/my-bids` | User | B6, B8 |
| GET | `/me/bids` | User | B6 |
| GET | `/auctions/:id/results`, `/auctions/:id/results/bids.csv` | Public | B7 |
| GET | `/payments/:id` | Owner | B5 |
| POST | `/payments/:id/cancel` | Owner | B6 |
| POST | `/payments/webhooks/:provider` | Provider signature | B5 |
| GET | `/payments/return/:provider` | Public | B5 |
| GET | `/me/orders`, `/orders/:id` | Owner | B9 |
| PUT | `/orders/:id/delivery` | Owner | B9 |
| POST | `/orders/:id/pay` | Owner | B9 |
| GET, PUT | `/me/limits` | User | B10 |
| POST | `/me/break`, `/me/self-exclusion` | User | B10 |
| GET | `/me/notifications`, `/me/notifications/unread-count` | User | B11 |
| POST | `/me/notifications/:id/read`, `/me/notifications/read-all` | User | B11 |
| — | `/admin/*` (see B12 table) | Staff | B4, B7, B12 |
| GET | `/auctions/:id/live`, `/me/summary` (polling) | Public, User | B8 |

## Sources

- HuluBid: reference product and game rules
- Chapa developer docs (direct charge): payment types and verify step
