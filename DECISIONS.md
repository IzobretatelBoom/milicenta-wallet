# Decisions

Why this project is built the way it is, in the owner's own words.

## Money type

Chosen: `NUMERIC(18, 2)` in PostgreSQL, `Prisma.Decimal` in application code and 2-decimal JSON numbers at the GraphQL boundary (`prisma/schema.prisma`, `src/wallet.logic.ts`).

Binary floating point cannot represent most decimal money values exactly. If the template's `Float` / `DOUBLE PRECISION` were kept, the README output would contain artefacts such as `0.30000000000000004` after adding `0.10` and `0.20`, or a balance like `5723.679999999999` instead of `5723.68`, and balance comparisons near a limit could be wrong. `NUMERIC(18, 2)` stores cents exactly, `Prisma.Decimal` does the arithmetic exactly, and values are rounded to 2 decimals once when mapped to GraphQL `Float`. Input amounts are validated to be positive with at most 2 decimal places and capped so that cents stay inside JavaScript's safe integer range when converted for the API response. I chose decimal over integer cents because `NUMERIC(18, 2)` keeps SQL readable and lets PostgreSQL enforce the scale; the integer-cents alternative would avoid decimal.js but requires converting on every read and write.

## Primary keys and seed data

Chosen: kept `SERIAL` ids; added a migration that advances the three sequences after the seed (`prisma/migrations/20261220120000_wallet_hardening/migration.sql`).

The seed migration inserts explicit ids (users `1..10`, accounts `101..1001`, transactions `1..70`), but creating a table with `SERIAL` only creates the sequence at `1`. The first insert after the seed would therefore try to reuse id `1` and fail with a duplicate-key error on `users_pkey` / `accounts_pkey` / `transactions_pkey`. The hardening migration calls `setval(pg_get_serial_sequence(...), MAX(id), true)` for each table after seeding; after that the first generated ids are `11` / `1002` / `71`. A hard-coded sequence value would break on a different seed, so I derive it from `MAX(id)`. I kept integer ids because the seed and API examples already depend on them; UUIDs would be a larger breaking change with no need for this task.

## Balance and available

Chosen: `balance` is the sum of `COMPLETED` incoming transactions minus `COMPLETED` outgoing transactions; `available = balance - active outgoing HELD holds`; incoming holds never increase `available` (`src/wallet.logic.ts`).

Only `COMPLETED` rows represent posted money movements; `FAILED` rows are ignored. A `HELD` row is an active reservation while it has no child transaction. If it has a child (`COMPLETED` or `FAILED`), the hold is resolved and no longer reserves money; a `COMPLETED` child is then counted in `balance` as an ordinary completed transaction. For example, account `101` in the seed has completed incoming minus outgoing of `5723.68`, and one active outgoing hold (id `22`, `300.00`), so `available` is `5423.68`. Id `4` (`HELD 45.67`) is ignored because child id `5` completed it; id `25` is ignored because child id `26` failed it; id `27` (`HELD 1000` into `101`) does not increase available because the money has not settled. I did not mutate the status of old holds in the seed; reading the parent/child relationship keeps the source data untouched and deterministic.

## Monthly stats

Chosen: UTC calendar months (`YYYY-MM`), only `COMPLETED` transactions, own-account transfers excluded, refunds/chargebacks counted by their own direction in the month posted, and stats split per `(month, currency)` with a `currency` field (`src/wallet.logic.ts`, `src/wallet.types.ts`).

PostgreSQL stores `created_at` as `TIMESTAMPTZ`; I convert to UTC in JavaScript and group by `getUTCFullYear()` / `getUTCMonth()`. This matters in the seed: `2026-03-01 01:00:00+03` (id `21`) is `2026-02-28 22:00 UTC` and belongs to February, while `2026-01-31 23:30:00-05` (id `11`) is `2026-02-01 04:30 UTC` and also belongs to February. UTC is explicit, deterministic and independent of the server's local timezone.

A transaction between two accounts belonging to the same user (for example id `6`, `101 -> 102` for Alice) is an internal transfer: it changes account balances but is neither income nor expense for the user, so it is excluded from `income`, `expense` and `count`. Every other completed transaction is counted by direction: incoming money is income, outgoing money is expense. Refunds and chargebacks are therefore not netted against the original transaction; for example, Alice's refund ids `9`, `13`, `21` appear as income in the month they were posted, while the original payment id `8` stays an expense. This is a cash-flow view: it is simple to explain, never invents negative monthly totals, and matches what happened to the wallet balance that month. I chose it over retroactively adjusting the original month because that would rewrite historical reports whenever a refund arrives.

Accounts in different currencies are never added together: each result row is one `(month, currency)` bucket. The required README query does not select `currency` because the task's query shape omits it, so rows for the same month can appear several times (for Alice in `2026-02` and `2026-03`, for Bob in several months); adding `currency` to the selection makes the split explicit. There is no FX-rate data in the schema, so converting to one base currency would require inventing rates.

`count` is the number of completed external transactions included in that bucket (both income and expense, including refunds, excluding internal transfers, holds and failed rows).

## Mutations and concurrency

Chosen: every mutation runs in one PostgreSQL transaction and locks all involved account rows with `SELECT ... FOR UPDATE` in ascending id order before reading the ledger and inserting; `idempotency_key` is a unique column used to make retries safe (`src/wallet.service.ts`).

The template's in-process promise map and nginx replica pinning cannot protect two replicas: a retry or another client can reach the other process, and nginx balancing/failover breaks the assumption. Database row locks are shared by all replicas. A withdrawal/transfer locks its source account (a transfer locks both account rows sorted by id to avoid deadlock when opposite transfers run concurrently), then recomputes balance and available from the now-stable transaction rows under the lock, rejects the operation if `available < amount`, and inserts the new `COMPLETED` transaction before committing. A concurrent request waits on the row lock, then reads the committed result and sees the updated balance. I choose this over `SERIALIZABLE`/advisory locks because row locks are precise, easy to reason about and avoid retry storms. I chose derived ledger balance over a mutable `accounts.balance` column so there is a single source of truth; indexes on `account_from`, `account_to`, `parent_id` and `created_at` support lookups.

Each mutation accepts an optional `idempotencyKey`. It is stored in `transactions.idempotency_key` with a unique index. If the same key is seen again with the same operation/accounts/amount, the existing transaction is returned (no second posting); if the parameters differ or the key is reused for another operation, the API returns a conflict error. Concurrent requests with the same key are serialized by the account locks, and a unique-constraint race is resolved by re-reading the winner. I verified this with two application processes: two concurrent `withdraw` calls of `80` on an account with `100` produced one success and one `Insufficient available funds`; two concurrent deposits with the same key produced one transaction id and credited the account once.

## Nested data in GraphQL

Chosen: one `prisma.user.findUnique` with nested `include` for accounts and their incoming/outgoing transactions (plus children ids) using `relationLoadStrategy: 'join'`; balances, available and monthly stats are computed in TypeScript from the loaded rows (`src/wallet.service.ts`).

The README query is one SQL query (Prisma relation-join mode, enabled via the `relationJoins` preview feature) and no per-field resolvers or DataLoaders are needed, so there is no N+1 behaviour. It does over-fetch the full ledger even when a client omits `transactions` or `monthlyStats`; for the README query (with `transactions` included) that is exactly the data needed, and even without `transactions` it remains one query. If the wallet grew much larger I would split the stats into a dedicated resolver/query or batch loader and select only requested columns; for this task the simpler aggregate load is easier to test and gives one consistent snapshot of the ledger.

## Database initialization

Chosen: migrations run once in a dedicated `migrate` Compose service (`npx prisma migrate deploy`) and application replicas start only after it exits successfully (`docker-compose.yml`).

The template's Docker conventions suggested running `prisma migrate deploy` inside every replica's start command. That makes startup slower and lets replicas race on migrations (even if Prisma takes a lock, one request may see a half-migrated database or fail under a concurrent deploy). A one-shot service with `depends_on: condition: service_completed_successfully` makes ordering explicit; in Kubernetes the equivalent is a Job/Helm hook before the Deployment, and a second migrate run is a harmless no-op because all migrations are recorded. Migrations are additive and include the sequence fix, so a fresh `docker compose up` reaches the seed state deterministically. The runtime image does not need the Prisma CLI because migrations do not run inside app containers.

## Dockerfile

Chosen: multi-stage Alpine image (`deps` -> `build` -> `runtime-deps` -> `runtime`) running `node dist/main.js` as the unprivileged `node` user, port `3917` everywhere (`Dockerfile`, `src/main.ts`, `.env.example`, `nginx.conf`, `docker-compose.yml`).

The template Dockerfile (`COPY . .`, then `npm run start:prod` without installing or building) could not start at all. The builder installs all dependencies, generates the Prisma client, compiles Nest and leaves dev dependencies/toolchain behind; the runtime image copies only production `node_modules`, compiled `dist`, and `package.json`, with `openssl` (needed by Prisma) and no source, tests, Prisma CLI or `make`. This keeps the image small and fast to start and removes the build toolchain from production. Health checks use `/health` with 10s interval/5s timeout/5 retries. The dedicated `migrate` service reuses the `build` stage, so one Dockerfile serves both purposes. I removed `make` from the image because container start-up no longer shells through Make targets; `make up` remains a convenience on the host.

## Template conventions

Chosen: kept the modular NestJS bootstrap (`app.enableShutdownHooks()`, startup logging, port `3917`), Prisma schema/data migrations under `prisma/migrations`, unit tests under `tests/`, and the commit/decision formats; changed or removed the template conventions that were unsafe for a multi-replica production service.

From the template conventions I kept the NestJS boot conventions, Prisma migration conventions, test directory layout, commit message trailer and the requirement to record rationale here. I changed the GraphQL loading convention from "plain eager load in one call" only in implementation detail: it is still one eager Prisma query, now with `relationLoadStrategy: 'join'`; I did not add the suggested `numberScalarMode: 'integer'` because money must be decimal/Float. I removed the template's architecture of Nest microservices + TCP transport + CQRS: for a wallet with two entities and a single database, that adds network failure modes and boilerplate without isolation or scaling benefit; a modular monolith with one resolver/service keeps the transaction boundary. I removed float money, in-process per-account locks, the 30s balance cache and nginx replica-pinning assumptions from the wallet conventions вЂ” they are incorrect with two replicas and crash/failover. I replaced Jest with Vitest because the template had no Jest setup and Vitest runs TypeScript ESM tests without extra transform configuration; tests still live only in `tests/`. The generated Prisma client stays out of git (the template `.gitignore` already ignores it; generated by npm scripts and the Docker build) instead of being committed as the template Prisma conventions suggested, so there is one source of truth and smaller diffs.

## What I delegated

Chosen: I implemented the domain rules, schema migration, GraphQL types/resolver, service logic, Docker setup and docs for this task; routine code generation (Prisma client), compilation, formatting and dependency installation were delegated to the standard CLI tools, and I checked the result with `npm run build`, `npm run lint`, `npm test` (14 unit tests) plus manual GraphQL queries and mutation/concurrency checks against a local PostgreSQL with two application processes.
