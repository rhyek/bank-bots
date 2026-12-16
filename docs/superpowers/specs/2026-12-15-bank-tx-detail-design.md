# Transfer detail from the bank's own history pages — design

> **The identification rules this document set down now live in the `tx-identify` skill**
> (`.claude/skills/tx-identify/`), which is kept current and wins wherever the two differ. This
> document is the record of the design and of the evidence at the time; it is not updated.

Date: 2026-12-15. Status: approach A chosen by the owner; reviewed by a builder check, the advisor
and a Codex adversarial review; owner's decisions recorded below; awaiting approval of the whole design.

## Why

BAC's monthly statement — what `scrape-txs` reads — describes a transfer only by a reference:
`TF:ACH PERSONAS 900422685`, `TF: ACH INMEDIATO 900449724`, `TEF A : 912345678`. It never names who
received the money. On 2026-12-15 that left ~$33k of 2026 transfers with no payee, and the owner had
to sign in to Banca en Línea to find out that $23,800 had gone to his ex-partner (separation
settlement), $2,100 was September's rent, and three transfers were to his own Banco Industrial
account.

BAC _does_ publish who was paid: **Consultar → Histórico transaccional** lists each transfer with
its reference and the counterparty's name, and each transfer's own detail page adds the
counterparty's bank, account number and the owner's typed note. This design makes the scraper read
that page on every BAC run, store what it shows in a new, bank-agnostic table, and lets `tx-payees`
use it to mark own-account transfers and to give transfers a payee.

Success: the owner never has to sign in to a bank to find out where his money went.

## Goals

- Every BAC run also reads Histórico transaccional, type **Transferir** (local ACH/TEF, sent and
  received) and **Transferencias Internacionales** (sent and received), for each scraped account,
  and stores one row per history entry.
- The table is generic: other banks become new `source` values, not new tables.
- Each detail row joins to its statement row by evidence the statement already carries.
- `tx-payees` uses the detail to:
  1. mark a transfer between two tracked accounts when the detail names a tracked account;
  2. set a **payee only** (no category) when the counterparty account was already used in a
     transfer that has a payee;
  3. give the AI tier the counterparty's name, bank and the owner's note as evidence.
- Backfill everything BAC still publishes (about six months back), spread over several runs.

## Non-goals

- Banco Industrial (no equivalent page known; the table leaves room for it).
- "Pagos de Tarjetas", "Pagos de servicios", "Pagos de impuestos" history types.
- Showing the detail in the web app (a natural follow-up).
- Recovering transfers older than BAC's ~6-month window.

## Anti-goals

- **Never pair on amount + date.** A detail joins to a statement row by reference; a transfer is
  marked only when the bank names the tracked account. (Standing rule: `transfer-rules.ts`.)
- **The history step must not cost statement data.** Nothing the history step does — scraping,
  parsing, persisting, logging out — can fail or retry the statement scrape.
- **Failing silently.** A failed or incomplete history read alerts; gaps it may have caused are
  reported, never skipped over.
- **A copied category for a person.** The same person is paid for different reasons, so for a
  transaction with counterparty evidence no tier copies a category.
- **A false transfer mark.** It clears payee and category and hides real spending. Every mark needs
  bank-named evidence and an unambiguous account identity.
- **Overwriting the owner's own choices.** Payees and categories set by hand are never changed by
  this feature.
- **`bank_tx` gets a second writer.** The detail lives in its own table.

## What is known about the pages (2026-12-15, observed in a signed-in session)

- List: `https://<host>/ebac/module/transfer/showTransferQuery.go`. Form fields: `productId`
  (a `<select>` of the login's accounts; option **text** carries the account number, option value is
  an opaque token), `startDate` / `endDate` (`DD/MM/YYYY` text inputs), `transactionSelect` (type;
  "Transferir" and "Transferencias Internacionales" are options whose values are page URLs).
  Selecting an account in `productId` reloads the page. The search runs from the **"Aceptar"** link;
  the "Consultar" image at the bottom is a different action (detail of checked rows) and raises an
  alert if none is checked.
- List columns: `Estado` (`Enviada` | `Recibido`), `Fecha` (`DD/MM/YYYY`, the date it was sent —
  can be days before the statement's posting date: 19/06 vs 22/06), `Referencia`, `Cuenta Origen`
  (holder name), `Cuenta Destino` (holder name), `Monto` (`1,300.00 USD`, a link).
- Detail: clicking the amount opens `showTransferQueryDetails.go` (a POST; browser _back_ lands on an
  error page, so navigate to the list URL again instead). It shows: origin bank + account + holder,
  debit amount, exchange rate, **destination bank + account number + holder**, credit amount,
  **Descripción** (the owner's note), Referencia, Tipo de Transferencia (`GuateACH`, …), Estado,
  Fecha with time (`19/06/2026 18:07:02`).
- Reach: a 01/03–15/12 query returned rows from 19/06 onward; 01/01–18/06 returned "no se obtuvo
  detalle de transacciones" — **the same answer as a genuinely empty range**. Treat the window as
  ~6 months, and never read that answer as proof that a range was empty when it is near or past the
  window's edge.
- **Join key observed:** `Referencia` equals `bank_tx.doc_no` on every row checked — ACH
  (`900422685`), TEF (`406424696` on a `TEF A : 912345678` row), `BACHON BCO` (`23401681`), and an
  inbound `TEF DE:…` (`406425352`, `Recibido`). This shows equality on samples, **not** uniqueness
  over time (BAC doc numbers are generic elsewhere; see migration 0014).
- **Not yet observed** (the builder reads these from the scraper's own signed-in session — a dry run
  with its trace kept, as the `fix-scrape-bugs` skill does for authenticated pages — and records
  them here before writing code that depends on them):
  - the "Transferencias Internacionales" list and detail;
  - how the detail prints a destination at Banco Industrial and at another BAC country;
  - whether the list paginates;
  - what a session expiry or a CDN block looks like on these pages.

## Approaches considered

- **A. A separate detail table joined by reference (chosen).** One row per history entry; joins to
  `bank_tx` by account + reference + amount, so it does not matter which is scraped first. Generic.
- **B. Columns on `bank_tx`.** One source per transaction, and the statement scrape stops being the
  only writer of those rows. Rejected.
- **C. Raw page JSON only, parsed by consumers.** No typed key to match on. Rejected.

## Design

### Tables (`@bank-bots/db`, migration 0019)

**`bank_tx_detail`** — one row per history entry.

| column                    | type        | notes                                                                                                                                          |
| ------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                      | uuid        | PK, uuidv7 app-side                                                                                                                            |
| `bank_account_id`         | uuid        | NOT NULL FK → `bank_account.id`: the scraped account the entry belongs to                                                                      |
| `source`                  | text        | NOT NULL; `bac-transfers` \| `bac-international-transfers`                                                                                     |
| `reference`               | text        | NOT NULL; the bank's reference                                                                                                                 |
| `direction`               | text        | NOT NULL; `out` \| `in` (from `Enviada` / `Recibido`)                                                                                          |
| `date`                    | date        | NOT NULL; the date the bank lists (send date, not posting date)                                                                                |
| `occurred_at`             | timestamptz | nullable; detail page date + time, America/Guatemala                                                                                           |
| `amount_cents`            | bigint      | NOT NULL; the **account-side** amount, signed like `bank_tx`: the debit for `out`, the credit for `in` (other-side amount and FX go in `data`) |
| `status`                  | text        | the bank's status text                                                                                                                         |
| `transfer_type`           | text        | nullable; `GuateACH`, …                                                                                                                        |
| `counterparty_name`       | text        | the other side's holder name (from the list)                                                                                                   |
| `counterparty_bank`       | text        | nullable until the detail page is read                                                                                                         |
| `counterparty_account`    | text        | nullable until the detail page is read; as printed                                                                                             |
| `counterparty_account_id` | text        | nullable; the canonical identity (see "Account identity"), what matching compares                                                              |
| `memo`                    | text        | nullable; the detail page's Descripción                                                                                                        |
| `data`                    | jsonb       | every label/value pair the list row and detail page showed                                                                                     |
| `evidence_hash`           | text        | NOT NULL; hash of the fields matching uses (direction, amount, counterparty name/bank/account id, memo); changes only when that evidence does  |
| `detail_fetched_at`       | timestamptz | null while only the list row is known                                                                                                          |
| `created_at`/`updated_at` | timestamptz | `trg_set_updated_at`; **and** `trg_replica_notify` (it has an `id`)                                                                            |

Identity: unique on `(bank_account_id, source, reference, date, amount_cents)`. Two different
transfers that reuse a reference differ in date or amount and are kept apart; a re-read of the same
entry lands on the same row. A re-read that disagrees with the stored row on a field the key does
not cover (a different counterparty for the same key) is **not merged**: it is logged as a conflict,
the stored row keeps its values, and the run reports `detailConflicts`.

**`bank_tx_detail_read`** — read coverage per `(bank_account_id, source)`: `last_complete_date`
(date), `updated_at`. PK on the pair, **no `id`**, not replicated: it gets `trg_set_updated_at` only
— `replica_notify()` reads `NEW.id`, and installing it here would abort the first write.

Migration 0019 adds those triggers by hand (drizzle-kit does not generate them), and is tested
against the test-profile Postgres with real inserts and updates on both tables. Neither table is
granted to Supabase's `anon`/`authenticated` roles (migration 0018's rule).

### The join (per source, one function in `@bank-bots/db`, used by both apps)

A detail and a statement row match when all hold:

- same `bank_account_id`; the statement row is not a `reconcile` row;
- `bank_tx.amount_cents = d.amount_cents` (which also fixes the direction by sign);
- the source's reference rule — `bac-transfers`: `bank_tx.doc_no = d.reference` (observed);
  `bac-international-transfers`: **to be read from a real page** (the one known inbound international
  row reads `I002016880 …` with `doc_no = 2016880`);
- the statement date is on or after the detail date, and no more than 10 days after it.

The match must be **one-to-one in both directions** across every source: exactly one statement row
for the detail, and exactly one detail for the statement row. Anything else is unmatched. Because a
later row can make a match ambiguous, the join is evaluated when it is used, never stored.

### Account identity

Matching never compares printed numbers. `counterpartyAccountId(printed, printedBank)` in
`@bank-bots/db` turns what the bank printed into a canonical `<institution>:<country>:<number>`
id, or **null** when it cannot be sure (unknown institution, masked or partial number, an unobserved
format). Tracked accounts get the same id from `bank_account` (`bank_key` gives institution and
country). Rules, from observed values only, each with a spec:

- BAC: the full IBAN is the account; BAC's domestic number inside a BAC IBAN is the known second
  spelling of the same account.
- Banco Industrial: its statement pads with `000`; how **BAC's detail page** prints a BI account is
  not yet observed and must be before a rule is written.
- Any other institution: the printed number with spaces and dashes removed, scoped to the printed
  institution.

A transfer mark needs the detail's id to equal **exactly one** tracked account's id. The payee tier
compares ids too. Real third-party numbers never appear in specs, fixtures or docs: fixtures use
invented numbers of the same shape.

### Scraper (`scrape-txs`)

- **Order inside the BAC flow:** statements for every account first, exactly as today, and their
  rows are handed back to the job. Logging out becomes best-effort (a failed logout is logged, never
  thrown). Then, **only if the run's history budget allows**, the history step runs in its own
  try/catch, after the statement data is already collected.
- **What a history read covers:** per `(account, source)`, `startDate` = the earlier of
  `last_complete_date − 15 days` and the date of the oldest stored entry still waiting for its detail
  page (so a queued entry stays visible in the list), or today − 6 months when nothing is stored;
  `endDate` = today.
- **A read is complete** only when the page shows the requested account (by the number in the
  selected option), the requested type and dates, and every page of the list was read. Only a
  complete read advances `last_complete_date` (to `endDate`). "No se obtuvo detalle" counts as an
  empty complete read only when `startDate` is at least 30 days inside the window; nearer the edge it
  is incomplete.
- **Gaps:** when `last_complete_date − 15 days` is already more than ~5 months back at read time,
  entries may have aged out unseen. The run records the possibly-lost interval in its result and the
  alert email names it (like the statement months cap does).
- **Detail pages:** for each list entry not yet stored with a `detail_fetched_at`, oldest first (the
  nearest to expiring), open its detail page; return by navigating to the list URL and re-running
  the query. Entries already detailed are refreshed from the list only.
- **Budget, shared by the whole BAC site per batch:** the two BAC logins run one after the other, so
  one login's history step must not get the site to block the next login's statements. A batch
  carries one budget for history work on BAC: at most **10 detail pages** (configurable; raised only
  after a few weeks of clean runs) and a wall-clock limit. History stops at once — and the budget is
  spent — on any sign of throttling or a lost session (an Access Denied page, a redirect to login,
  an unexpected page). Statement scraping never consumes or checks this budget.
- **Persistence, separate from the statements:** statements persist in their own transaction
  exactly as today. History rows and their `bank_tx_detail_read` update persist in **a second,
  independent transaction, before** the statements' one. A failure there is caught, recorded and
  alerted; it cannot fail, roll back or retry the statement persistence. (The write order only
  makes the usual case cheap — `tx-payees` does not rely on it; see below.)
- **Dry run:** detail rows go to `scraped.json` alongside the statement rows.
- **Run result:** `RunResult` gains `details` (upserted), `detailPagesRead`, `detailsPending`
  (entries still waiting for a detail page), `detailConflicts`, and `detailsError: { message,
  tracePath? }` / `detailsGap: { from, to }` when present. The REST DTO and the `scrape-txs`
  CLAUDE.md REST table carry them.
- **Alerts:** a failed or incomplete history read, a conflict, or a possible gap sends one email
  `Scrape bank txs: transfer history needs attention for <bankKey>`. The run stays `succeeded`. A
  failed history step keeps its trace like a failed attempt does.
- **Backfill:** nothing special: the first runs find no coverage row and read ~6 months; the budget
  spreads the detail pages over later runs, oldest first.

### `tx-payees`

- **Replica:** `bank_tx_detail` joins the replica descriptors and the SQLite schema.
- **Order-independent resolution.** Delivery order between Postgres and the replica is not
  guaranteed (notifications are handled concurrently; reconnect delta sync emits no
  `row-persisted`). So:
  - when a `bank_tx_detail` row is persisted, its joined statement row (if any) is enqueued;
  - `enqueue` keeps a **dirty flag**: a transaction re-enqueued while it is being processed runs
    again after the current pass, instead of being dropped;
  - every sweep (boot, reconnect, daily) also selects statement rows whose joined detail's
    `evidence_hash` differs from the one recorded on their latest automated verdict (below).
- **Every automated verdict records the evidence it saw:** `matcher_result.data.evidenceHash` = the
  joined detail's `evidence_hash`, or null when there was none. A transaction is **re-opened** for
  automated matching when its current joined evidence differs from the one its latest automated
  verdict recorded. This replaces "re-ask `none` once": it covers a `none` given without the detail,
  a list-only detail later enriched by its detail page, and a detail committed while an AI call was
  running — and identical re-reads change nothing.
- **What a re-opened transaction may change:** a transfer mark may be added. A payee or category set
  by hand is never changed (a mapping with no automated verdict after it counts as by hand). An
  **automated** payee that the new evidence contradicts is replaced (owner decision 2).
- **Transfer rule `bank-detail-names-tracked-account`** (`TRANSFER_RULES`, spec from real rows with
  invented numbers): the joined detail's `counterparty_account_id` equals exactly one tracked
  account's id → a transfer to that account. A partner row is marked too only when exactly one row on
  that account fits: opposite amount, within the join's date window, and the same reference (BAC to
  BAC) or its own detail naming this account back. Otherwise only the proven side is marked. A
  transaction already marked as a transfer to a **different** account is left alone and logged.
  Writes a `transfer` row to `matcher_result` like today.
- **Tier order for a transaction with a joined detail that names a counterparty** (no change for
  any other transaction):
  1. `counterparty`: the payee of the most recent automated-or-manual mapping whose joined detail
     has the same `counterparty_account_id` and direction — **payee only**;
  2. otherwise `exact` / `rule` may supply a payee — **payee only**;
  3. then the AI tier in **category-only** mode (payee fixed), or in full mode when no payee was
     found.
     Writes `matcher_result` `type = 'counterparty'` with `data = { detailId, sourceTxId,
     evidenceHash }`.
- **Category-only AI.** A new outcome and a guarded writer that sets `category_id` only and can never
  change `payee_id`; the agent's schema for this mode has no payee field and its tools cannot create
  payees. Declining writes `type = 'category-none'` (terminal for the category, re-opened by new
  evidence like any verdict). An error writes nothing: the backlog now also selects rows with a
  payee, no category and no `category-none`, so it is retried on the next sweep.
- **AI context and privacy.** The prompt gets the counterparty's name, bank, memo and transfer
  type; account numbers are never passed, and any run of 6+ digits in the memo is masked. A
  counterparty that looks like a private individual (no business markers) is marked as such in the
  prompt, with an instruction not to search the web for them. The payee-location agent gets the same
  treatment for payees created from such counterparties: it records `location_kind = 'unknown'`
  without a web search.

### Docs

Root `CLAUDE.md` (schema: both tables; the BAC section), `projects/scrape-txs/CLAUDE.md` (the step,
budget, coverage, result fields, alerts), `projects/tx-payees/CLAUDE.md` (the rule, tier order,
category-only mode, evidence-based re-opening), the `fix-scrape-bugs` skill (the history pages'
selectors and quirks).

## Calls made while writing this up (the owner can overturn any)

- **Payee only, for every tier, when there is counterparty evidence** — the owner chose payee-only
  for repeat counterparties; applying it to `exact`/`rule` too is what keeps that choice from being
  bypassed by repeated BAC descriptions like `TEF A : 912345678`.
- **The owner's own untracked accounts are not stored.** The history page lists every account of
  the login; an entry whose counterparty is one of the login's own accounts that is not tracked is
  dropped whole (no row, nothing in `data`), per the standing "only five accounts" rule.
- **Budget of 10 detail pages per batch to start**, oldest first, stopping on any throttling sign.
- **Re-opening by evidence fingerprint** instead of "re-ask once".

## Process

- Nothing is committed without the owner's word: the builder and any subagent leave changes
  uncommitted and report the diff.
- New test files are `*.spec.ts` and use `test(...)`.
- Applying migration 0019 to the real (Supabase) database waits for the owner's go-ahead.
- Tests the change needs beyond unit specs: the migration against the test database; an
  interrupted backfill (budget runs out, next run resumes oldest first); detail and statement rows
  replicated in either order; an ambiguous join; repeated transfers to one counterparty for
  different purposes; an interrupted category pass.

## Owner decisions (2026-12-15)

1. **The Banco Industrial side of a BAC → BI own transfer is paired, strictly.** An exception to
   "never pair on amount + date", allowed only on top of the BAC side's bank-named proof. The BI row
   is marked as the partner only when all hold: the BAC side's detail names that exact tracked BI
   account (by account id); the BI row's description is an ACH credit from the owner's own name
   (`ACH CARLOS ROBERTO GONZA…`); its amount is exactly the opposite of the BAC side's; it posted 0–3
   days after the BAC side's send date; and exactly one BI row fits. Otherwise only the BAC side is
   marked. This is its own rule in `TRANSFER_RULES` (`bac-to-bi-own-ach`), with a spec from real rows
   (invented amounts) including the ambiguous and out-of-window cases.
2. **Late detail replaces automated payees.** When a re-opened transaction's counterparty evidence
   points to a different payee than the one an automated tier (`exact`, `rule`, `ai`, `counterparty`)
   gave it, the payee is replaced and the category cleared for a category-only pass; a
   `matcher_result` row `type = 'counterparty'` with `data.replaced = { payeeId, categoryId,
   verdictId }` records what changed. Hand-set payees and categories are never touched.
3. **Third-party account numbers and names are stored in Supabase** in `bank_tx_detail`, like the
   rest of the financial data (the public API cannot reach the table). They are never passed to an
   AI agent, and never appear in code, specs, fixtures or docs.
4. **(Later the same day, replacing "payee only".)** Once a transfer's payee is known — from the
   counterparty tier or from `exact`/`rule` — its category is the category of **that payee's most
   recent categorized transaction** (`payee-category` verdict). The AI's category-only pass runs only
   when the payee has no category in its history.

## Left to the builder

- Selectors and parsing for the list and detail pages; the international pages entirely; the
  account `<select>`; pagination; how a lost session looks — all from a dry run's trace, recorded in
  "What is known about the pages".
- International transfers' currency fields (account-side amount in `amount_cents`, the rest in
  `data`).
- The heuristic for "looks like a private individual".

## As built (2026-12-15) — where the implementation differs from the above

- **International transfers are not read.** "Transferencias Internacionales" describes itself as
  outgoing _and_ incoming, yet returned nothing for an account with several inbound wires in the
  window. Until that page is understood, the BAC flow reads only `bac-transfers`, and
  `statementDocNoFor('bac-international-transfers')` returns null (no join).
- **What `bac-transfers` covers:** transfers the owner sent (ACH, BAC-to-BAC, regional) and
  BAC-to-BAC transfers received. It does **not** list incoming ACH from other banks (`ACH DE …`),
  incoming international wires (`I00… <sender>`) or cash deposits.
- **Reaching the page:** a direct request redirects to `showError.go`; the flow goes through the
  sidebar menu. Details are read through BAC's combined detail page — check up to **10** rows (BAC's
  own limit) and press "Consultar" — with one page per row as the fallback.
- **The budget counts page loads** (a combined page = one load, up to 10 details), default 10 per
  site per batch. The **time limit is per login's history step** (`startSession`), not per batch;
  the page allowance and a stop stay shared across the site's logins.
- **Own untracked accounts** are stored as stub rows (`status = 'own-untracked-account'`, every
  counterparty field and `data` empty) instead of being dropped, so they are not refetched daily.
- **Account identity rules added from real pages:** BAC prints a Banco Industrial account as `215` +
  its 10 digits; a Costa Rican IBAN's bank code names the institution (`0102` = BAC San José) even
  when the page prints a code like `CR01`; `BAC | HONDURAS`-style names give the BAC entity's
  country.
- **An empty first read counts as complete** (no earlier coverage to protect); later empty reads
  count only well inside the window.
- **Verified on real data:** 36 entries (Jun 19 – Dec 15) all joined one-to-one to their statement
  rows; `bac-to-bi-own-ach` re-linked both own transfers it was tested on (Nov 4, Dec 1).
