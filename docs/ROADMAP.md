# Qedami Bid — backend build roadmap

One section per working session, in order. A section is done when every acceptance
criterion in `docs/backend-spec.md` has a passing test.

| # | Section | What it delivers | Depends on | Status |
|---|---|---|---|---|
| B1 | Project setup, config, health | Monorepo, Prisma schema + migration, config, error format, `/health`, `/time`, cron entry, seed | — | ☐ |
| B2 | Accounts and authentication | Phone OTP register, login, refresh rotation, CSRF, cookies, console SMS | B1 | ☐ |
| B3 | Profile, age, account status | `/me`, password/phone change, close account, `EligibilityService.canBid` | B2 | ☐ |
| B4 | Auctions and lifecycle | Admin CRUD + publish/cancel, timed state machine, public list and detail | B1, B2 | ☐ |
| B5 | Payments | Provider interface, Mock + Chapa, checkout, webhook → verify, `applyVerifiedStatus`, refunds | B1, B2 | ☐ |
| B6 | Bid placement | `POST /auctions/:id/bids`, 8 ordered checks, idempotency, my-bids | B3, B4, B5 | ☐ |
| B7 | Winning logic engine | `computeResult`, SQL cross-check, result job, public results + bids.csv | B4, B5, B6 | ☐ |
| B8 | Live feedback and polling | `AuctionAmount`/`AuctionStats` counters, `/live`, ETags, feedback modes | B6, B7 | ☐ |
| B9 | Winner checkout | Orders, delivery address, winner payment, forfeit and fallback winners | B5, B7 | ☐ |
| B10 | Responsible participation | Spending limits, 24h cool-off on raises, breaks, self-exclusion | B3, B6 | ☐ |
| B11 | Notifications | SMS + in-app, am/en templates, quiet hours, notification endpoints | B2, B5–B9 | ☐ |
| B12 | Admin API and audit log | Admin endpoints, append-only audit, staff 2FA, no live bid data for staff | B4–B11 | ☐ |
| B13 | Security and anti-fraud | Postgres rate limits, fraud signals, security checklist | B2–B12 | ☐ |
| B14 | Background jobs on cron | `JobsService`, `JobRunner`, advisory lock, job catalogue, admin job list | B1 (early), all | ☐ |
| B15 | Testing and deployment | Full test suite, e2e journey, CI, cPanel deploy, backups | all | ☐ |

Note: B14's runner is built in skeleton form during B1 and grows as sections enqueue jobs;
the full catalogue, monitoring and admin list land in B14 itself.

## Phases (matching the frontend spec)

1. **Foundation** — B1
2. **Accounts** — B2, B3
3. **Auctions** — B4
4. **Bidding** — B5, B6
5. **Winning** — B7, B8
6. **Winner checkout** — B9
7. **Safety** — B10, B13
8. **Operations** — B11, B12, B14
9. **Launch** — B15

## Open decisions (confirm before launch)

- [ ] Winner does not pay in 48 h → fallback to next unique bid (default, `WINNER_FALLBACK_MAX=2`) or forfeit outright?
- [ ] Late payments → refund the entry fee (default) or never refund?
- [ ] Pre-close visibility → `OWN_STATUS` (default) or `BLIND` per auction?
- [ ] Licensing: does this format need a lottery licence in Ethiopia, and what identity checks come with it?
