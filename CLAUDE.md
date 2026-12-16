# bank-bots

Personal automation that pulls the owner's bank transactions from Central American banks into
Postgres, where they are given a payee + category and browsed in a web app. It exists because these
banks have no usable export / API, so transactions are scraped from their online-banking web UIs
with a headless browser and normalized into Postgres.

> **YNAB is gone.** This project used to sync into **YNAB** (You Need A Budget) through a Go
> program, `projects/update-ynab`. That program and the one-shot scripts that imported from YNAB
> are deleted (all in git history); no code talks to YNAB anymore. What remains is data: YNAB's
> **payees + categories** and each transaction's **payee/category mapping** were mirrored into
> Postgres (`payee`, `category_group`, `category` tables + `bank_tx.payee_id`/`category_id`). The
> `ynab` block that used to sit in the `config` row, and the YNAB token and budget id, are removed.

## Architecture at a glance

```
   ┌─────────────────────┐        ┌─────────────────────────┐
   │  scrape-txs (TS)     │        │  Postgres (Supabase)    │
   │  Playwright scraper  │ ─────▶ │  bank_account, bank_tx, │
   │  per bank login      │ upsert │  payee, category, config│
   └─────────────────────┘        └─────────────────────────┘
         reads config
```

1. **Scrape** — `scrape-txs` logs into one bank (selected by a bank key), scrapes each account's
   transactions for the target month(s), resolves each account to its `bank_account.id`, and
   **upserts** them into `bank_tx`.
2. **Store** — Postgres is the source of truth. `bank_tx` (one row per transaction, keyed by
   `bank_account_id`) + `bank_account` (the account registry) + `payee`/`category_group`/`category`
   (imported from YNAB); a single-row `config` table holds, as JSON, which accounts to scrape and
   where each bank's credentials are in Bitwarden.

**Nothing runs in AWS anymore.** The scraper used to run daily on AWS Lambda (~13:00 UTC); those
Lambdas, the Terraform `infra/`, the Serverless config and the GitHub Actions deploy workflow have
all been torn down and deleted. The scraper is now a NestJS service run under stackctl. It has **no
schedule of its own**: the daily run is a **Claude desktop scheduled task** (`bank-bots-daily`, 07:00
America/Guatemala) that starts the stack, calls `POST /scrape` for every bank, fixes and re-runs a
failed bank, runs tx-payees' sweep, fills the gaps it can match with high certainty, and reports
(design: `docs/superpowers/specs/2026-12-15-scheduled-claude-run-design.md`). The in-app cron used to
fire only while a stackctl session happened to be open, and missed a month that way. A failed run
still emails an alert.

## Repository layout (pnpm monorepo)

| Path                     | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projects/db/`           | `@bank-bots/db` — shared Drizzle schema + client library. Owns the DB schema, migrations, and drizzle-kit. Consumed as **TypeScript source** (its `exports` point at `src/`; no build/emit) via the workspace link, by scrape-txs, tx-payees and web.                                                                                                                                                                                                                                                                                                                                                |
| `projects/scrape-txs/`   | NestJS service around the Playwright scrapers: REST endpoints to scrape every bank login as one batch (the two BAC ones in turn, Banco Industrial alongside) or one on demand, and a `scrape_run` history. No schedule of its own: the daily scheduled Claude task calls it. `https://scrape-txs.bank-bots-dev.workstation.rhyek.com`. Imports `@bank-bots/db`. See its own `CLAUDE.md`.                                                                                                                                                                                                             |
| `projects/tx-payees/`    | NestJS service. Keeps a local SQLite **replica** of Postgres and runs its **`payee-resolver`** module, which matches unmapped transactions to a payee + category in three tiers: exact description, `matching_rule` regex, then an **agent** (Claude Agent SDK) that can research a merchant and create the payees/rules its answer needs. Before those, it marks **transfers** between two tracked accounts (`transfer_bank_account_id`), which get no payee. It also records **location**: where each payee is, and where the owner was when each transaction was bought. See its own `CLAUDE.md`. |
| `projects/web/`          | `@bank-bots/web` — TanStack Start (SSR) web app for browsing transactions: a YNAB-style transactions list with payee/category, time-window + search filters, and inline payee/category editing, plus a **Spending** page (per-month inflow/outflow/left-over + a category-group breakdown, drilling into a figure's transactions and on into the transactions list with that row highlighted). Reads/writes Postgres via server functions over `@bank-bots/db`. `https://web.bank-bots-dev.workstation.rhyek.com`. See its own `CLAUDE.md`.                                                          |
| `stackctl.config.ts`     | Local dev orchestration (see "Running" below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `docker-compose.yaml`    | The repo's infrastructure, run by stackctl's `infra`: one service, `db` (Postgres 15). **Disabled in the development profile**, which still uses Supabase; it is test profile's database.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `.env.development`       | Committed. The **port allocation** — bank-bots' block of `~/Dev/reserved_port_ranges.txt`, one `*_PORT` per service plus the dev reverse proxy's — and `ROOT_DOMAIN`. The only place a port number is written.                                                                                                                                                                                                                                                                                                                                                                                       |
| `.env.test`              | Committed. Test profile's twin of the above (every port + 25) plus the `DB_*` settings of the local `db` container, from which it builds `DATABASE_URL` and which the compose file interpolates. See "Test profile".                                                                                                                                                                                                                                                                                                                                                                                 |
| `.env.development.local` | Secret (gitignored), **development profile only**: `DATABASE_URL` for the real database on Supabase. Kept out of `.env.local` on purpose, so the test profile never loads it.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `.env.local`             | Secrets (gitignored) for every profile: `MAILER_*`. The scraper's Bitwarden bot credentials are in `projects/scrape-txs/.env.local`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## The banks

Three "bank keys", each = one bank login. A scrape **run** is one bank key; the daily schedule
starts a run for each. Banks of different sites scrape concurrently, but the two BAC keys scrape one
after the other: started in the same second, BAC's CDN refused both ("Access Denied").

| Bank key            | Bank / country              | Login flow                                                                              | Config accounts                                                     |
| ------------------- | --------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `bancoIndustrialGt` | Banco Industrial, Guatemala | `bienlinea.bi.com.gt` (código + usuario + contraseña)                                   | `3250099185` (checking), `3388707` (savings)                        |
| `bacGt`             | BAC Credomatic, Guatemala   | `baccredomatic.com` → pick country → "Banca en Línea" → `sucursalelectronica.com` login | `904201043` (USD checking), `CR07010200009697902868` (USD checking) |
| `bacCr`             | BAC Credomatic, Costa Rica  | same code as bacGt, `country: 'Costa Rica'`                                             | `CR93010200009615666272` (USD checking)                             |

**Account types.** `config.banks.<key>.accounts[].type` selects the scrape path, and for
`bancoIndustrialGt` it is `checking` (Bi en Línea's _Monetarias_) or `savings` (_Ahorros_) — two
different sections of the site with different navigation, so the type is load-bearing, not a label.
An unknown type is now a build error rather than a silent skip.

> **Savings accounts reach back only two months.** Bi en Línea publishes savings statements as
> ACTUAL (current month) and ANTERIOR (previous) only. Its _Personalizado_ form looks like a free
> date range, but the month selector offers exactly those two values and the date inputs only narrow
> within them — an older range returns "La cuenta no posee movimientos" rather than an error. So
> **`3388707` has no reachable history before the previous month**, and asking for an older month
> logs a skip and leaves stored rows untouched (it must not return an empty list: the scrape reads
> "nothing scraped" as "the bank deleted these" and would wipe the month). A checking account in the
> same run still backfills normally.

`bacGt` and `bacCr` share `src/scrape/banks/bac/scrape.ts`; `bancoIndustrialGt` has its own
`src/scrape/banks/banco-industrial/scrape.ts`. A bank config supports **multiple accounts** (the `accounts`
array), scraped in one login session.

## `scrape-txs` (the scraper)

A NestJS 12 service; its own `CLAUDE.md` has the module layout, the isolation rules and the REST
contract. The short version:

- `src/scrape/scrape.controller.ts` — `POST /scrape` (a **batch** of every bank key: what the daily
  scheduled task calls), `POST /scrape/:bankKey` (body: `months`, `account`, `dryRun`), both answering
  `202` at once; `GET /scrape/runs/:runId`, `GET /scrape/runs`. Validated with `nestjs-zod`.
- `src/scrape/scrape-runs.service.ts` — a batch stores a `scrape_run` row per bank, fetches the
  credentials of all its banks in **one** Bitwarden session (`src/credentials/`), then forks into
  one job per bank. One bank per run at a time (a second request gets `409`). A failed run emails a
  `Scrape bank txs failed for <bank>` alert (to `MAILER_ME`).
- `src/scrape/scrape-job.service.ts` — one bank: its **own headless Chromium**, **retries** (2
  attempts, 5 minutes apart, **fresh browser context per attempt** so a retry doesn't inherit
  cookies/session), then upserts results. Each failed attempt saves a Playwright **trace** under
  `projects/scrape-txs/storage/runs/<runId>/`: `trace.zip` for the final one, `trace-attempt-<n>.zip`
  for an earlier one.
- `src/scrape/banks/bac/scrape.ts`, `src/scrape/banks/banco-industrial/scrape.ts` — the per-bank
  Playwright flows.
- `src/bank-config/config-schema.ts` — Zod schema validating `config.data` (its `banks` object).
- DB access is via the shared **`@bank-bots/db`** package (`projects/db`), not a local module. It
  owns the Drizzle client (`drizzle-orm/node-postgres` over `pg`), `schema.ts` (the source of truth,
  bootstrapped once via `drizzle-kit pull`, then evolved code-first), the migrations (`drizzle/`),
  and drizzle-kit. It also re-exports the drizzle-orm query operators (`inArray`, `eq`, …) so it's
  the sole owner of `drizzle-orm` (avoids duplicate-instance type clashes under pnpm). The scraper
  imports `{ db, bankTx, inArray, … }` from `@bank-bots/db`; reads use the RQB (`db.query.*`),
  writes/tx use the core API (`insert().onConflictDoUpdate()`, `delete()`, `db.transaction()`). It's
  consumed as **TS source** — no build/emit, so no `.js` extensions in its imports; consumers
  transpile it (scrape-txs and tx-payees via oxc-node, the web app via Vite). Not a stackctl service (no process);
  the workspace link + package `exports` wire it in.

**Months**: if none are requested, a run covers every month from 10 days before the bank's last
successful full scrape (read from `scrape_run`) through the current month — and never fewer than the
current month plus the previous one through the 10th, which catches late-posting transactions. So a
gap (the machine asleep at 07:00 for a week across a month end) is covered by the next run that does
happen; a missed day is not re-run. That reach is capped at 4 months: older
months are not scraped, and the owner is emailed the list to backfill by hand.

**Upsert semantics** (`scrape-job.service.ts` + the per-bank scrapers): each account is first resolved to its
`bank_account.id` (`ensureBankAccount()` upserts the registry row). Insert into `bank_tx`; on
conflict against the `(bank_account_id, date, doc_no, description, amount_cents, occurrence)` unique index, only
`amount_cents` is updated (this leaves any backfilled `payee_id`/`category_id` intact on re-scrape). It
also computes deletes (transactions in the DB for the scraped months that are no longer present on
the bank site) and removes them — so a scrape reconciles a month, it doesn't just append.

## Database schema (Supabase Postgres)

Fourteen tables, all **singular**. **RLS is disabled** (the DB is reached only via a direct Postgres
connection, which bypasses RLS). Supabase's Data API (REST + GraphQL) cannot reach them: its
`anon`/`authenticated` roles hold no privilege on any table, nor on tables created later (migration
0018 revoked both). Never grant to those roles — with RLS off, a grant publishes the table.

> **Id convention — every new table gets a uuidv7 primary key**, generated app-side via
> `uuid().primaryKey().$defaultFn(uuidv7)` (PG 15 has no `uuidv7()`, so generation is always in
> application code). `bank_account`, `bank_tx`, `matching_rule` and `scrape_run` all follow this.
> **Exceptions:** `payee`/`category`/`category_group` keep the **YNAB uuids** they were imported
> with — those are foreign identifiers, not ids we mint. `owner_day_location` is keyed by its
> `date` and `place_field` by its `field`: each holds one row per day / per city field by
> definition.

Note that uuidv7 sorts lexicographically by creation time, so `ORDER BY id` is insertion order. It is
**not** transaction chronology — for that, order by `bank_tx.date`. (The 6786 rows that predate the
uuidv7 migration all carry that migration's timestamp; only their relative order is meaningful.)

**`bank_account`** — canonical account registry. `config.banks.<key>.accounts` still drives which
accounts get scraped + their credentials; this table gives each `(bank_key, account_number)` a stable
id that `bank_tx` references. Unique index `bank_account_unique_cols` on `(bank_key, account_number)`.
The scraper upserts rows here at scrape time via `ensureBankAccount()`.

| column           | type        | notes                                                                                |
| ---------------- | ----------- | ------------------------------------------------------------------------------------ |
| `id`             | uuid        | primary key (uuidv7, app-generated)                                                  |
| `bank_key`       | text        | e.g. `bacGt`                                                                         |
| `account_number` | text        | e.g. `904201043`, `CR93…`                                                            |
| `type`           | text        | `checking` (from config)                                                             |
| `currency`       | text        | `'USD'` for all rows (every tracked account is USD)                                  |
| `name`           | text        | nullable; human label set from the web app. Null → UI falls back to `account_number` |
| `created_at`     | timestamptz | `now()`                                                                              |

**`bank_tx`** — one row per bank transaction (renamed from `bank_txs`; `bank_key`/`account_number`
replaced by the `bank_account_id` FK). Amounts are the bank's raw number (currency lives on `bank_account`).

| column                     | type        | notes                                                                                                                                                                                                                                                                                                                      |
| -------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                       | uuid        | primary key (uuidv7, app-generated)                                                                                                                                                                                                                                                                                        |
| `bank_account_id`          | uuid        | **NOT NULL** FK → `bank_account.id`                                                                                                                                                                                                                                                                                        |
| `month`                    | text        | `YYYY-MM` (the statement month scraped)                                                                                                                                                                                                                                                                                    |
| `date`                     | date        | transaction date                                                                                                                                                                                                                                                                                                           |
| `doc_no`                   | text        | bank's document number (often non-unique / generic)                                                                                                                                                                                                                                                                        |
| `description`              | text        | bank's description                                                                                                                                                                                                                                                                                                         |
| `amount_cents`             | bigint      | integer cents; negative = debit, positive = credit                                                                                                                                                                                                                                                                         |
| `occurrence`               | smallint    | default 1. Tells apart bank rows identical on account, date, doc no, description and amount (BAC doc numbers are generic): 1 for the first such row on the statement, 2 for the next. Set by the scraper (`numberOccurrences`)                                                                                             |
| `payee_id`                 | text        | nullable FK → `payee.id`; backfilled from YNAB                                                                                                                                                                                                                                                                             |
| `category_id`              | text        | nullable FK → `category.id`; backfilled from YNAB                                                                                                                                                                                                                                                                          |
| `transfer_bank_account_id` | uuid        | nullable FK → `bank_account.id`; the _other_ account for a transfer between two tracked accounts (payee/category stay null). Each side is its own row pointing at the other account. Written by `tx-payees`' transfer rules, never by the scraper; the web app shows `Transfer: <account>` and Spending leaves the row out |
| `country`                  | text        | nullable; ISO 3166-1 alpha-2 code of where **the owner was** when the purchase happened. Not where the payee is (that is `payee.country`): an Amazon order placed from home is `GT` here and `US` on the payee. Written by `tx-payees`, never by the scraper                                                               |
| `location`                 | text        | nullable; the place within `country`, from the same lookup: the city or area the owner's day resolved to, or the payee's own place when the payee is `local` in that country                                                                                                                                               |
| `reconcile`                | boolean     | manual reconciliation row — not on any bank statement. Scrapes never delete these, and `tx-payees` never matches them. **Replaced the old `doc_no = 'RECONCILE'` sentinel**, so new rows can carry a real doc number                                                                                                       |
| `created_at`               | timestamptz | `now()` on insert (not touched on conflict-update)                                                                                                                                                                                                                                                                         |
| `updated_at`               | timestamptz | maintained by the `trg_set_updated_at` trigger; the replica's delta-sync watermark                                                                                                                                                                                                                                         |

Unique index `bank_tx_unique_cols` on `(bank_account_id, date, doc_no, description, amount_cents,
occurrence)` — the upsert conflict target and effective natural key. Without `occurrence` a bank
listing the same charge twice could be stored only once, and `SUM(amount_cents)` drifted from the
bank's balance.

**`scrape_run`** — one row per scrape of one bank login, written by `scrape-txs` (`id` uuidv7,
`bank_key`, `trigger` = `schedule`|`manual`, `status` = `running`|`succeeded`|`failed`, `started_at`,
`finished_at`, `months` text[] = the statement months scraped, `account` = set when only one account
was scraped, `dry_run`, `result` jsonb = `{ upserted, deleted, balancesUpdated, dryRunPath?, details?,
detailPagesRead?, detailsPending?, detailConflicts?, detailsError?, detailsGap? }` (the `details*`
fields are the BAC transfer-history step's),
`error` jsonb = `{ message, stage, tracePath? }`). It is the run history the REST endpoints serve,
and what a run with no months requested reads to decide how far back to scrape: the newest row that
is `succeeded`, not `dry_run`, has no `account`, and covered the month it ran in. A row left
`running` by a stopped process is failed on the service's next boot. Not replicated to `tx-payees`.

**`matcher_result`** — audit log of every payee/category decision, from every matching tier
(`id` uuidv7, `bank_tx_id` → `bank_tx`, `type` = `exact`|`rule`|`ai`|`none`, `payee_id`,
`category_id`, `source_tx_id` = the transaction an exact/rule match copied from, `matching_rule_id` =
the rule that fired, `data` jsonb, timestamps). Written by `tx-payees`. A `type = 'none'` row is
**terminal**: the backlog sweep stops asking for a payee for that transaction, which is what keeps
inter-account transfers (which can never have a payee) from costing an AI call on every sweep.
Re-ask one with `DELETE FROM matcher_result WHERE bank_tx_id = '<uuid>' AND type = 'none';`

It also holds **`type = 'location'`** rows: one per lookup of where the owner was for a transaction,
with `data = { purchaseDate, rule, country, location, final }`. `rule` is which lookup rule decided
it (`single-country`, `description-country`, `travel-day`, `payee-country`, `posting-lag`, `none`); `final` is false while any day the
lookup rests on could still change, and such a transaction is looked up again on a later sweep. A row
with any other `rule` (`by-hand`) was set by hand, and no lookup writes over it.

And **`type = 'transfer'`** rows: one per side of a transfer `tx-payees` marked, with
`data = { rule, partnerTxId }`: the transfer rule that recognised it, and the other side's row when
that could be told apart. So **any query for payee verdicts must filter on `type`**.

The daily scheduled task's own assignments are **`claude`** rows (`data = { reasoning, evidence,
categorySource }`), written by tx-payees' `assign` script; they count as set by hand.

Transfer bank detail adds five more: **`counterparty`** (a payee taken from an earlier transfer to
the same counterparty account; `data.replaced` when it replaced an automated payee),
**`payee-category`** (the category copied from that payee's most recent categorized transaction),
**`ai-category`** (the category-only AI pass, when the payee has no category yet), **`category-none`**
(that pass declined; terminal for the category until the evidence changes), and **`evidence`** (the
transaction was looked at again with new detail and nothing changed). Every automated verdict
records `data.evidenceHash` — the joined `bank_tx_detail.evidence_hash`, or null — and a transaction
is re-opened when its current evidence differs. See `projects/tx-payees/CLAUDE.md`.

**`bank_tx_detail`** — what a bank's own history pages say about a movement its statement shows only
by a reference; today BAC's **Histórico transaccional** (who a transfer went to or came from, their
bank and account, the owner's note). One row per history entry (`source` = `bac-transfers` |
`bac-international-transfers`, `reference`, `direction`, `date` = the send date, `amount_cents`
signed like `bank_tx`, `counterparty_name` / `_bank` / `_account` / `_account_id` (canonical, what
matching compares), `memo`, `data` jsonb, `evidence_hash`, `detail_fetched_at` = null while only the
list row is known). Unique on `(bank_account_id, source, reference, date, amount_cents)`. Written by
`scrape-txs`, replicated to `tx-payees`. It joins to `bank_tx` by evidence, never a stored FK:
account + reference (= `doc_no`) + amount + posting 0–10 days later, one-to-one in both directions
(`projects/db/src/detail-join.ts`). Third parties' account numbers live here by the owner's choice
(2026-12-15) and are never passed to an AI agent. An entry whose counterparty is one of the owner's
own **untracked** accounts is stored with every counterparty field empty
(`status = 'own-untracked-account'`). Design: `docs/superpowers/specs/2026-12-15-bank-tx-detail-design.md`.

**`bank_tx_detail_read`** — `(bank_account_id, source)` → `last_complete_date`: how far each
account's history has been read completely. A read starts 15 days before it (or at the oldest entry
still waiting for its detail page); no `id`, not replicated.

**`owner_day_location`** — where the owner was on each calendar day (UTC-6): `date` (primary key),
`country` (ISO alpha-2, null when unknown), `location`, `basis` (`observed` by the location tracker
| `inferred` from card charges or the surrounding days | `unknown`), `confidence`
(`high`|`medium`|`low`), `provisional` (true until the day is resolved at 10+ days old; provisional
days are resolved again), `data` jsonb (the evidence shown to the resolver and its reason),
timestamps. Written by `tx-payees`' day location resolver (an agent), one run of up to 14 days at a
time. Transactions look their day up here with no AI. To have days resolved again, delete their
rows; the transactions that used them are only redone if their `location` rows are deleted too.

**`place_field`** — what the 5-character "city" field at the end of a 30-character bank description
stands for: `field` (primary key, e.g. `GUATE`), `country` (ISO alpha-2; **null means the field is
not a place**, e.g. `OPENA` on an OpenAI charge), `place` (`Guatemala City`), `data` jsonb (the
descriptions the resolver was shown), timestamps. Filled by `tx-payees` (an agent), once per distinct
field. It is how a purchase at a physical business is placed in the country its own description
names. To correct an entry, update the row (or delete it to have the field asked about again),
then **restart `tx-payees`**: it loads this table once per process. Transactions already located
with a final lookup are not redone on their own; delete their `location` rows in `matcher_result`
to have them looked up again.

**`payee_location_result`** — audit log of every payee location decision (`id` uuidv7, `payee_id`
→ `payee` ON DELETE CASCADE, `kind`, `country`, `location`, `data` jsonb = the agent's summary,
confidence and the transaction that triggered it, timestamps). The values themselves live on
`payee`.

**`payee`** (`id`, `name`, `country`, `location`, `location_kind`), **`category_group`** (`id`, `name`, `hidden`), **`category`** (`id`,
`name`, `group_id` → `category_group`, `hidden`) — imported wholesale from YNAB by a one-shot
backfill script (`backfill-ynab-mappings.ts`, since deleted; in git history). It also set
`bank_tx.payee_id`/`category_id` for every YNAB tx that had **both** a payee and a category,
matching it back to a `bank_tx` by `(bank_account, date, doc_no, amount)` — using the YNAB tx's own
date/amount + the `doc_no` parsed from its memo `ref: <YYYYMMDD_docno>`. (Only YNAB txs that had been
synced survived to match, so older `bank_tx` rows with no YNAB counterpart stayed unmapped. That
budget had **no** native YNAB transfers, so the import set no `transfer_bank_account_id`.)

`payee.country` / `location` / `location_kind` say where **the business** is, and are set by
`tx-payees`' payee location matcher (an agent with web search), once per payee. `location_kind` is
`local`, `chain`, `remote`, `unknown`, or NULL (not looked up yet); what each means and how a payee
is classified is the `tx-identify` skill's (`.claude/skills/tx-identify/agents/payee-location.md`).

`location_kind` is the terminal marker: the matcher runs only while it is NULL. To re-ask, set it
back to NULL: `UPDATE payee SET location_kind = NULL WHERE id = '<id>';`

**`matching_rule`** — merchant patterns used by the tx-payees app's `payee-resolver` module (`id` uuidv7, `label`,
`pattern`, `priority`, `enabled`, `created_at`, `updated_at`; unique index on `label`). A rule holds
**no payee/category**: it only decides _where to look_. The answer always comes from the most recent
already-mapped transaction whose description matches — a rule that pinned an answer would reintroduce
the `forcePayee` behavior that was deliberately removed. `pattern` is a **JS regex source** (no
delimiters, no flags) evaluated in SQLite against the replica, because Postgres `~*` is POSIX and
cannot express the negative lookahead some patterns need. Seed with
`pnpm -C projects/tx-payees run seed-matching-rules` (idempotent, upserts on `label`). Rules are
live-replicated, so editing one in `psql` takes effect without restarting the agent.

**`config`** — single row, `id = 'general'`, `data json`. The whole app config lives in this JSON
blob (which accounts to scrape). Shape:

```jsonc
{
  "banks": {
    "bancoIndustrialGt": { "bitwardenItemId": "…", "accounts": [{ "type", "number" }] },
    "bacGt": { "bitwardenItemId": "…", "country": "Guatemala",  "accounts": [{ "type", "number" }] },
    "bacCr": { "bitwardenItemId": "…", "country": "Costa Rica", "accounts": [{ "type", "number" }] }
  }
}
```

> **Bank credentials live in Bitwarden, not here.** Each bank's `bitwardenItemId` names a login item
> in the `automation` collection of the owner's `Personal` Bitwarden organization; the owner updates
> passwords there (e.g. from the browser extension) and nowhere else. The scraper reads them per batch
> through the `bw` CLI (`src/credentials/`: unlock → `sync` → `get item` per bank → lock), logged in as a
> dedicated read-only bot account whose CLI state is in `storage/bitwarden-cli/`. The bot's
> `BW_CLIENTID` / `BW_CLIENTSECRET` / `BW_PASSWORD` are in `projects/scrape-txs/.env.local`
> (gitignored; single-quote values containing `$`, or stackctl's loader expands them). Username and
> password are the item's own login fields; Bi en Línea's "Código" is its `campoInstalacion` custom
> field. A Bitwarden failure fails the run before any browser opens.
>
> `config.data` holds no secret anymore (the YNAB token it carried is removed). `.env.development.local`
> carries `DATABASE_URL` and `.env.local` the mailer password: never print those.

## Running things

Local runs go through **stackctl** (see the `stackctl` skill / `node_modules/stackctl/docs`). Each
service has a port in the committed `.env.development` and a public dev hostname: stackctl's dev
reverse proxy serves `https://<package>.bank-bots-dev.workstation.rhyek.com` (`scrape-txs`, `tx-payees`,
`web`) for as long as a session is running, with a status page for a package that is stopped.
`pnpm stackctl show-config` prints every resolved port and origin; nothing else should repeat a
number. Every scrape is started over HTTP: by the daily scheduled task, or by hand.

```bash
S=https://scrape-txs.bank-bots-dev.workstation.rhyek.com
# Scrape one bank. Answers 202 with the run; body fields are all optional.
curl -s -X POST $S/scrape                 # every bank, one batch (what the daily task calls)
curl -s -X POST $S/scrape/<bankKey> -H 'content-type: application/json' \
  -d '{"months": ["2026-05", "2026-06"], "dryRun": true}'   # also: "account": "<number>"
curl -s $S/scrape/runs/<runId>   # running | succeeded | failed (+ result / error)
curl -s $S/scrape/runs           # the 50 most recent runs

# The service alone, when no stackctl session is running it (PORT + .env injected). The hostname
# only answers while a stackctl session runs the proxy, so reach this one on its port:
pnpm stackctl run scrape-txs start
S=http://localhost:$(pnpm -s stackctl show-config | jq '.services["scrape-txs"].port')

# Typecheck
pnpm -C projects/db run typecheck          # @bank-bots/db (source-only lib)
pnpm -C projects/scrape-txs run typecheck
pnpm -C projects/scrape-txs test            # node --test
pnpm -C projects/tx-payees run typecheck
pnpm -C projects/tx-payees test             # node --test (TxMatcher unit tests)

# DB migrations (Drizzle) — live in @bank-bots/db. Edit projects/db/src/schema.ts, then, from the
# repo root, through stackctl so DATABASE_URL is the development one (the REAL database):
pnpm stackctl exec -- pnpm -C projects/db db:generate  # diff schema.ts → new drizzle/NNNN_*.sql migration
pnpm stackctl exec -- pnpm -C projects/db db:migrate   # apply pending migrations (tracked in drizzle.__drizzle_migrations)
# (The test database is migrated for you by `pnpm stackctl --profile test infra up`.)
# pnpm -C projects/db db:pull      # (rarely) re-introspect the live DB back into schema.ts
# The pre-existing tables were baselined into Drizzle's journal once via drizzle/stamp_baseline.sql,
# so `migrate` skips the 0000 baseline and only applies later migrations.
# NOTE: `db:generate` needs a TTY to resolve renames (table/column) and refuses to run in a
# non-interactive shell. For a rename or a data-preserving migration, hand-author the .sql and
# transform the previous meta/NNNN_snapshot.json — see 0003_finalize_bank_tx for the pattern
# (split the additive part into a normal `generate`, then a hand-written finalize; validate the
# hand-authored snapshot by re-running `db:generate` and expecting "No schema changes").

# tx-payees app: replica + payee-resolver. Matches unmapped transactions on boot, then continuously.
pnpm stackctl run tx-payees start                    # (it refuses to start without PORT)
pnpm -C projects/tx-payees run seed-matching-rules   # one-shot, idempotent; seeds matching_rule
# The daily run's two tx-payees entry points (see projects/tx-payees/CLAUDE.md):
curl -s -X POST https://tx-payees.bank-bots-dev.workstation.rhyek.com/payee-resolver/sweep   # sweep, wait, report
pnpm stackctl --profile development exec tx-payees -- pnpm -s run assign -- --tx <id> --payee <name> --reasoning '…' --dry-run

# web app: the transactions list. Hot-reloading dev server at https://web.bank-bots-dev.workstation.rhyek.com
# (stackctl injects PORT, PUBLIC_ORIGIN and DATABASE_URL).
pnpm stackctl                                # whole workspace
pnpm stackctl run web dev                    # just the web app
pnpm stackctl --profile test run web test       # vitest, against the test database only (see "Test profile")
pnpm -C projects/web run typecheck
pnpm -C projects/web run build                # must pass: proves the ~/ alias + srvx bundle emit
```

Inspect the DB directly with `pnpm stackctl exec -- sh -c 'psql "$DATABASE_URL"'` (add `--profile test`
for the test database).

**stackctl is the only env loader.** There is no `.envrc` (the old one exported the secrets into
every shell, where it outranked the env files). A shell here has none of these variables; a
command gets a service's environment through `pnpm stackctl exec <service> -- <command>`.

### Test profile

`--profile test` is a second copy of the stack that cannot reach the real database:

- **Its own database**: the `db` service of `docker-compose.yaml` (Postgres 15, loopback only),
  run by stackctl's `infra`. `.env.test` states its `DB_*` settings once and builds `DATABASE_URL`
  from them. The Supabase URL is in `.env.development.local`, which the test profile never loads. A
  `DATABASE_URL` exported in the shell would still outrank the file: the seed and the web tests
  each refuse a database that is not local, but the migration step applies to whatever it is
  given, so don't run test-profile infra from a shell that exports the real one.
- **Seeded when it is created**: every `infra up` applies pending migrations; the seed
  (`projects/db/seed/test-data.ts`, an invented household ledger) is written only into a `fresh`
  database — its first start, and after `infra destroy` or `infra up --reset db`. What a session
  writes afterwards stays until then, so **`pnpm stackctl --profile test infra up --reset db` is how
  to get the seed back**. The totals the web tests assert are the seed's `SEED_FACTS`, which the
  seed re-derives from its own rows when it runs; change a row and its fact together, then reset.
- **Its own ports and hostnames**: `.env.test` (the development ports + 25) and
  `https://<package>.bank-bots-test.workstation.rhyek.com`.
- **tx-payees** gets its own replica file and runs no agents (`projects/tx-payees/.env.test`).
- **Do not scrape in the test profile**: its `config` table is empty, so a `POST /scrape` there
  fails and emails a failure alert.

```bash
pnpm stackctl --profile test infra up            # start the database, migrate (and seed it if new), exit
pnpm stackctl --profile test infra up --reset db # wipe it and start again from the seed
pnpm stackctl --profile test run web test        # the web tests (they refuse to run in any other profile)
pnpm stackctl --profile test infra docker-compose exec db psql -U bank_bots
pnpm stackctl --profile test infra down          # stop it; the data is kept
# `infra destroy` and `infra up --reset` DELETE the test data (the seed comes back on the next
# start). Never a bare `docker compose`.
```

The web tests (`projects/web`, vitest) write to the database, so they run only here:
`src/test/require-test-database.ts` stops the suite unless the profile is `test` and the database is
local. The tx-payees and scrape-txs specs use in-memory fakes and need no database.

## Conventions & gotchas

- **How a transaction is identified is written once, in the `tx-identify` skill**
  (`.claude/skills/tx-identify/`): the bar for assigning a payee, the evidence to look for and in
  what order, how statement lines read, the category and location rules, and the owner's decisions.
  tx-payees' five agents load their instructions from its `agents/` folder, the daily scheduled task
  follows it for its gap-filling step, and `/tx-identify` runs it by hand. Change a rule there.
- **Scrapers break when a bank changes its site DOM** (a selector stops matching → 30s Playwright
  timeout). The **`fix-scrape-bugs` skill** documents the full diagnose→reproduce→fix loop and the
  trace-analysis cookbook; use it whenever a scrape fails or you're handed a trace/log. Known past
  break: BAC renamed its login button `.login-form__submit-btn` → `#confirm`.
- **`storage/`** is gitignored (traces and dry-run output under `projects/scrape-txs/storage/runs/`,
  the `bw` CLI state). Never commit trace zips.
- **Never handle bank passwords in plaintext.** Credential changes are done by the owner directly,
  in Bitwarden.
- **Currency** — **every account currently tracked is USD-denominated**. Currency lives once, on
  `bank_account.currency` (`'USD'` for all rows); `bank_tx` has **no** currency column (dropped in
  migration 0004 as redundant — an account is single-currency). If a non-USD account is ever added,
  set its `bank_account.currency`. Amounts are the bank's raw number regardless.
- Adding a new account = add it to the bank's `config.banks.<key>.accounts`, then scrape it (the
  `config` row is read on every batch, so no restart) — the scraper auto-creates the `bank_account` registry row (`ensureBankAccount`) and stamps
  `bank_account_id`.
- No AI attribution in commits/PRs (owner preference). Node scripts are authored as `.ts`.
