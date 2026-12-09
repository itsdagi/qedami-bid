# Project: Qedami Bid — Lowest Unique Bid platform

- Specs: `docs/backend-spec.md` (B1–B15), `docs/frontend-spec.md` (F1–F15, not yet imported)
- Roadmap and progress: `docs/ROADMAP.md` — tick a box only when its tests pass
- Monorepo: pnpm workspaces + Turborepo
  - `apps/api` = NestJS backend
  - `apps/web` = Next.js frontend (later)
  - `packages/shared` = enums, money helpers, error codes, generated API types
- Money is ALWAYS an integer number of santim (1 ETB = 100 santim). Never use floats for money.
- Timestamps are stored and sent as UTC ISO-8601. Display uses Africa/Addis_Ababa.
- Read the time only through the injectable `Clock` service, never `new Date()` in logic.
- Follow "Project structure and coding conventions" in `docs/backend-spec.md`.
- Build only the section you are asked for. Do not build later sections early.
- A section is done when its acceptance criteria pass: `pnpm --filter api test`

## Local setup

- PostgreSQL 16 runs locally (no Docker). Databases: `lub_dev`, `lub_test`,
  created once by `sudo bash scripts/setup-local-db.sh` (role `lub`, password `lub`).
- `pnpm dev` runs the API on port 4000 with hot reload.
- Tests always run against `lub_test`; `apps/api/.env.test` is loaded by `test/setup-env.ts`.
