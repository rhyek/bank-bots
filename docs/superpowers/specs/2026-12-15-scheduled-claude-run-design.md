# The daily run is a scheduled Claude task — design

> **The identification rules this document set down now live in the `tx-identify` skill**
> (`.claude/skills/tx-identify/`), which is kept current and wins wherever the two differ. This
> document is the record of the design and of the evidence at the time; it is not updated.

Date: 2026-12-15. Status: approved by the owner and built (2026-12-15).

## Why

The scraper's 07:00 cron only fires while a stackctl session happens to be open. None was from
Nov 21 to Dec 15: nothing was scraped, BAC had been failing since Nov 13, Supabase paused the
database for inactivity, and nobody found out for a month. What was missing was not matching logic
but someone who **starts the stack, notices failures, fixes them and says what happened**.

## The shape (the owner's)

A Claude desktop scheduled task, once a day, does what the cron did and more:

1. **Start the stack** (stackctl, development profile, headless) — or use one already running.
2. **Scrape every bank** through a new `POST /scrape` (no bank key): the same batch the cron
   started — one Bitwarden session, BAC logins in turn, one shared history budget.
3. **Check every run.** A failed bank is diagnosed and fixed with the `fix-scrape-bugs` skill, then
   that bank is scraped again, until it works or the limits below stop it.
4. **Run tx-payees' sweep** through a new endpoint that answers when the queue is empty, with what
   it decided and what it left unresolved. tx-payees keeps every tier it has, AI tier included.
5. **Review what is left** — transactions with no payee, or a payee and no category — and assign
   only what can be matched **with high certainty** (below). Everything else is left alone and
   listed. How that is done is the `tx-identify` skill
   (`.claude/skills/tx-identify/`), which the task's prompt points at; the same skill holds the
   instructions of tx-payees' own agents.
6. **Report**, then stop the stack if this run started it.

The in-app cron is **removed** (owner, 2026-12-15): one trigger, so the scheduled run and a cron
can never log in to BAC at once, and no run happens without the review.

## Goals / non-goals / anti-goals

- Goals: the daily scrape happens whenever the Mac is on with Claude open; failures are fixed or
  reported the same day; every day ends with a short report.
- Non-goals: replacing tx-payees' matching; a cloud run (the scrape needs this machine: Bitwarden's
  `bw` state, Playwright, stackctl).
- **Anti-goals:**
  - **Overzealous assignment.** Claude fills gaps only with high-certainty matches; a guess is worse
    than a blank. When in doubt, leave it and list it.
  - **Locking a bank account.** A bank whose login was **rejected** (credentials, not a selector) is
    never retried; the owner fixes it in Bitwarden.
  - **Unreviewed code in git.** Scraper fixes are left uncommitted for the owner, per his standing
    rule.
  - **Writing transactions.** `bank_tx` rows are only ever written by the scraper.

## Changes to the code

### scrape-txs

- **`POST /scrape`** (no bank key): starts the batch of every configured bank key, exactly as
  `ScrapeScheduleService`'s tick does today (`startBatch(all keys, …)`), and answers `202` with the
  runs (and `409` runs for banks already running). Body: `historyDetailPages` (optional), `dryRun`
  (optional). `GET /scrape/runs/:runId` and `GET /scrape/runs` follow them as today. Its runs are
  recorded with trigger `manual`, like any POST; `schedule` stays on old rows from the removed cron.
- **Remove `ScrapeScheduleService`** and its spec, and the cron's documentation; the months rule
  ("since the last successful full scrape") is unchanged and is what makes a missed day harmless.
- The alert emails stay: they are how a failure is noticed even if the scheduled run itself fails.

### tx-payees

- **`POST /payee-resolver/sweep`**: runs the sweep tx-payees runs at boot (transfers, backlog,
  evidence work), waits until the queue is idle, and answers with a summary: counts by verdict type
  written during the sweep, and the transactions since 2026-01-01 still lacking a payee (no terminal
  `none`) or a category, with id, account, date, description, amount and their latest verdict.
  `409` if a sweep is already running. The boot and 24-hour sweeps stay (the service is only up
  while the stack is).

### Claude's assignments

- Written to Postgres the way tx-payees writes (payee/category on `bank_tx`, a `matcher_result` row
  in the same transaction), with `type = 'claude'` and `data = { reasoning, evidence }`. A
  `claude` row counts as **set by hand** for tx-payees' rules (never replaced automatically). A
  small script in tx-payees does the write (`pnpm -C projects/tx-payees run assign -- …`), so the
  scheduled run never hand-writes SQL.
- **What counts as high certainty, where the evidence comes from and how a category is chosen** are
  the `tx-identify` skill's; the task's prompt points at it.

## The scheduled task

- Claude desktop scheduled task `bank-bots-daily`, cron `0 7 * * *` local (America/Guatemala).
  Runs while the app is open and the Mac awake; a run missed because the app was closed starts at
  next launch; a missed day is otherwise covered by the next run's months rule.
- Its prompt is self-contained: the six steps; the repo's `stackctl` skill and `fix-scrape-bugs`
  skill; the owner's rules (no commits; no killing processes by pattern; Chrome profile rules; no
  credentials ever typed; never retry a rejected login; never write `bank_tx`); the `tx-identify`
  skill for the gaps;
  limits (at most 2 fix-and-retry cycles per bank per day, and none for a rejected login).
- **The report** ends the run, in the task's own session (the app notifies the owner): per bank —
  scraped, months, rows, errors and fixes (with the uncommitted diff); tx-payees — what it decided;
  Claude — each assignment with its evidence; left for the owner — each unresolved transaction;
  anomalies — a balance that stopped matching, a new payer, an outflow out of the ordinary, a bank
  that has not scraped for more than a day.

## Left to the builder

- How the sweep endpoint knows the queue is idle and which verdicts belong to "this sweep".
- The `assign` script's arguments and its checks (the transaction exists, has no payee or was set
  by Claude before, the payee and category exist).
- Specs for both endpoints and the script; docs (root CLAUDE.md "Running things", both apps'
  CLAUDE.md, the stackctl note about the cron).
