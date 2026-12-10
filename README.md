# Qedami Bid

A lowest unique bid auction platform for Ethiopia. The lowest amount that exactly one
person bid wins the prize, and the winner buys it for that amount. Amharic and English,
prices in ETB, 18+.

- **Backend spec:** [`docs/backend-spec.md`](docs/backend-spec.md) — sections B1 to B15
- **Build roadmap:** [`docs/ROADMAP.md`](docs/ROADMAP.md)
- **Working agreement for Claude Code:** [`CLAUDE.md`](CLAUDE.md)

## Layout

```
apps/api          NestJS API (PostgreSQL, Prisma)
packages/shared   money helpers, error codes, enums, phone normalisation
docs/             specifications and roadmap
```

## Local development

Requires Node 22+, pnpm and a local PostgreSQL 16 (no Docker).

```bash
# 1. databases (once)
sudo bash scripts/setup-local-db.sh

# 2. dependencies and environment
pnpm install
cp .env.example apps/api/.env

# 3. schema and demo data
pnpm --filter api prisma:deploy
pnpm --filter api seed

# 4. run
pnpm dev                       # API on http://localhost:4000/api/v1
```

Useful checks:

```bash
curl http://localhost:4000/api/v1/health
curl http://localhost:4000/api/v1/time
node apps/api/dist/cron.js      # one cron pass: heartbeat + due jobs
```

Signing in locally: every seeded account uses the password `Qedami-Dev-4417`
(`SEED_PASSWORD`), so `+251911000001` is a ready-made admin. To register a new account,
ask for a code and read it back from the development SMS log:

```bash
curl -X POST http://localhost:4000/api/v1/auth/otp/request \
  -H 'Content-Type: application/json' \
  -d '{"phone":"0911234567","purpose":"REGISTER"}'

curl 'http://localhost:4000/api/v1/dev/last-sms?phone=0911234567'
```

`GET /dev/last-sms` is not registered when `NODE_ENV=production`.

Once signed in, `GET /api/v1/me` shows the profile and whether the account may bid:

```bash
curl -b cookies.txt http://localhost:4000/api/v1/me
```

Cookie-authenticated writes must echo the `csrf_token` cookie in `X-CSRF-Token`:

```bash
curl -X PATCH http://localhost:4000/api/v1/me \
  -b cookies.txt -H "X-CSRF-Token: $CSRF" \
  -H 'Content-Type: application/json' \
  -d '{"language":"am"}'
```

## Tests

```bash
pnpm --filter api test          # unit + integration, against lub_test
pnpm --filter shared test       # money helpers and friends
pnpm lint
pnpm typecheck
```

## Conventions that matter

- **Money is always an integer number of santim.** 1 ETB = 100 santim. Never a float.
  Text conversion lives only in `packages/shared/src/money.ts`.
- **Time is UTC everywhere**, ISO-8601 on the wire. Business logic reads the clock through
  the injectable `Clock` service so tests can freeze and move it. Display uses
  Africa/Addis_Ababa.
- **Errors** are always `{ "error": { "code", "message", "details" } }` with codes from
  `packages/shared/src/errors.ts`.
- **Nothing lives in process memory.** Jobs, live counters and rate limits are Postgres
  tables, because the production host runs the app behind Passenger with no Redis.

## Deployment

Shared cPanel hosting: the API runs as a cPanel Node.js app (`dist/main.js`) and a cron job
runs `dist/cron.js` every minute. See B15 in the backend spec.
