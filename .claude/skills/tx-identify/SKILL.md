---
name: tx-identify
description: Use when a bank transaction in bank-bots needs a payee, a category, a transfer mark or a location decided or corrected - "who is this payee", "what is this charge", unresolved / unmatched / uncategorized transactions, a wrong category or a wrong place on a purchase, a trip whose purchases are located in the wrong country, a payee with no country, or the daily run's gap-filling step. Also use before changing how tx-payees' agents identify transactions.
---

# Identifying a transaction

Every rule about deciding a transaction's **payee**, **category**, **transfer mark** and
**location** lives in this folder, once. Three readers use it:

| Reader                                       | Reads                                                       | How                                                                             |
| -------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------- |
| tx-payees' embedded agents                   | `agents/<name>.md`, one file each, verbatim                 | `projects/tx-payees/src/agent/skill-prompt.ts` reads the file from disk at boot |
| A Claude session (`/tx-identify`)            | this file, then the `agents/` file for the question at hand | the Skill tool                                                                  |
| The daily scheduled task (`bank-bots-daily`) | this file, for its gap-filling step                         | the Skill tool, or by reading this path                                         |

`agents/` holds the instructions of the five agents: `payee.md` (payee + category),
`category.md` (category only, payee fixed), `payee-location.md` (where a business is),
`owner-day.md` (where the owner was each day), `place-field.md` (what a 5-character city field
means). **They bind you too.** Read `agents/payee.md` before identifying anything: how a statement
line is laid out, when a country code means a separate payee, how a category is chosen, when to
give up. Where it names a tool (`find_similar_transactions`, `test_regex`), do the same thing with
read-only SQL.

**Where this file and an `agents/` file differ, this file wins for you.** The agent may settle a
payee from a web search, treat a known merchant with an uncertain category as a match, and create
a category or a matching rule; you may not. You work on what it declined (the `unresolved` list of
`POST /payee-resolver/sweep`), so its lower bar has already been tried.

**To change a rule, edit it here**, then restart tx-payees (it reads the files once, at boot), run
`pnpm -C projects/tx-payees test`, and run the evals (`evals/`):

- **The agents** (`evals/agents.json`): real transactions, the answer hidden in a throwaway copy of
  the replica, nothing written to Postgres.
  `pnpm -s stackctl --profile development exec tx-payees -- pnpm -s run eval:agents -- [--suite payee|payee-location] [--only <id>,…] [--prompts <older agents/ folder>] [--label <name>]`.
  Results (with real descriptions) go to `projects/tx-payees/storage/evals/<label>/`. A case is a
  transaction id and the expected answer's ids; add one for every mistake an agent makes.
- **This file** (`evals/evals.json`): invented scenarios for a Claude session, each run with and
  without the skill by the `skill-creator` skill's eval loop, graded on the listed assertions. An agent sees only its own file: nothing in this SKILL.md
  reaches it, so nothing about the owner's correspondence or the database belongs in `agents/`.

## Never

- **Never guess.** Assign only when the evidence names the payee (see "The bar"). An unresolved
  transaction costs the owner one click; a wrong payee is copied by the next matching transaction,
  and the one after.
- **Never insert, delete or edit a `bank_tx` row's date, amount or description.** Only the scraper
  writes those. No reconciliation row unless the owner asks in so many words.
- **Never pair two rows as a transfer between the owner's accounts on amount and date alone.** Only
  the bank's own record, or the owner saying so, proves one.
- **Never give a third party's bank account number to an AI agent, and never write one in a file,
  a spec, a fixture, a report or a search query.** In examples, invent the number.
- **Never put a private person's name into a web search.**
- **Never copy what you read in the owner's correspondence into a project file.** It goes only
  into an assignment's `--reasoning` / `--evidence`, in general terms, and into your report.
- **Never mention or store an account other than the five in the repo's CLAUDE.md.**
- **Never change a payee or category the owner set by hand**, unless the owner asks.
- **Never create a category on your own.** The owner decides: ask (interactive), or leave the
  transaction and say so (unattended).

## The bar: the evidence names the payee

Assign when one of these holds, and say which in `--evidence`:

1. The bank's own record of the transfer (`bank_tx_detail`) names the counterparty.
2. The owner already uses a payee for that same counterparty account or that same description.
3. The owner's own transfer receipt, for that authorization or reference number, names who was paid.
4. A receipt, order confirmation or booking for this charge names the merchant, and its date and
   amount match the row.
5. The owner's own messages name the person and say what the money was.
6. The owner tells you, in the conversation.

A refund is settled by the same six, applied to the link with its charge (see below).

Not enough: a merchant-looking description you recognise, a name that resembles a contact, an
amount that matches something, a web search result for a truncated name. tx-payees' agent has a
lower bar on purpose (a known merchant with an uncertain category is a match for it); yours is
higher because you are filling what it declined.

The category, first rule that applies:

1. The evidence says what the money was for, and it is one of the cases under "Categories" or a
   category whose name says exactly that (a doctor: General Health): pass it.
2. With the owner present and a category that only roughly fits (a plumber: Home Improvement?):
   ask him, recommending it.
3. The payee has history: leave `--category` out; the script copies the payee's most recent one.
4. A new payee, nothing else applies: `--category Uncategorized`, so the owner sets it once and
   every later payment copies it.

Pieces of evidence may be combined, and a message **to** the owner counts like one from him. A
refund is tied to its charge when the amounts are equal **and** something names the link: the
sender is the merchant, or a message says that refund is coming. An equal amount alone is nothing.

## Evidence, in this order

1. **The row and its bank record.** `bank_tx_detail` joins by evidence, never a stored key: same
   account, reference = `doc_no`, same signed amount, posted 0-10 days after the detail's date,
   one-to-one. It gives the counterparty's name, bank, transfer type and the owner's note.
2. **History.** Earlier transactions to the same counterparty or with the same description, and
   the payee they carry.
3. **The owner's transfer receipts** (personal_correspondence MCP). When he pays someone by
   transfer he sends them the receipt; its analysis carries the authorization or reference number,
   the name the destination account is saved under, the amount and his comment.
   - **Banco Industrial**: the receipt's authorization number **is** the row's `doc_no`.
   - **BAC**: the receipt carries the reference, which is the row's `doc_no`.
   - Search the `doc_no`, **never the number inside the line**: in `… A CTA GT <n>` and
     `TEF A : <n>` that number is the other person's account.
   - Search `terms: ["<doc_no>"]`, `sources: ["attachments"]`, `since` / `until` a few days either
     side of the date. **Keep every search narrow** (one to a few terms, a date window, a source):
     a wide one times out.
   - Check the receipt's amount and date against the row. One that does not match is not this
     row's receipt.
   - The chat it was sent in and the saved account name say who; the comment and the messages
     around it say what for.
   - A transfer to an account already seen on a receipt is the same recipient, whatever its line says.
4. **The owner's messages around the date**, by the name in the description or the detail
   (`find_contact`, then `read_history` for a few days). A deposit slip someone sent him, a
   request for payment with account details, a booking: each names a counterparty.
5. **A receipt or confirmation for a card charge.** Merchants email order confirmations,
   receipts and electronic invoices (an online order, a ride, a delivery, a subscription renewal);
   the bank sends a message asking him to confirm a purchase; he sometimes photographs a paper
   receipt or forwards one. Each names the merchant.
   - Search the merchant's name as the line shows it, or its most distinctive word, from three
     days before the row's date to the date itself: the bank's date is the posting date.
   - **Search his mailbox too.** personal_correspondence holds only email threads with an address
     saved on a contact, so a merchant's email is rarely there, and an empty result proves
     nothing. Use the Gmail connector (`search_threads`, with a query like
     `"<merchant>" after:YYYY/MM/DD before:YYYY/MM/DD`; then `get_thread` on a hit).
   - It is this row's receipt when the merchant, the date and the amount all match. A receipt in
     another currency matches when its total at about that day's rate gives the row's amount (the
     card's conversion adds a few percent); a receipt in the row's own currency must match to the
     cent.
6. **Travel bookings.** Flights, hotels, rentals and car hires come with confirmation emails
   (sometimes a PDF in a chat). Search Gmail for the airline, hotel or platform the line names, or
   for the booking around the trip, in a date window. A booking does two things:
   - **Identifies a charge** on an airline, hotel or travel-agency line, by its date and amount. A
     flight or a prepaid stay is charged when booked, often weeks before the trip; a hotel may
     charge at check-out; a deposit and the balance can be two rows. Category Travel.
   - **Gives a trip's dates**: the days he flew, the airports he connected through, check-in and
     check-out. See "A trip" under Location.
7. **The web**, for a business only, and only to learn what a named business is.

If the correspondence or Gmail tools are not available, skip those sources and say so.

## Reading a statement line

`agents/payee.md` has the two card layouts (25 characters ending in a country, 30 ending in a
5-character city), truncation, and what a country code means by where it sits. Bank-generated
lines name no merchant:

| Line                                                                | What it is                                                                                                                                                                                                                       | Where the answer is                     |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `BI-APP TRANSF A CTA GT <n>` / `BI-WEB …`                           | Banco Industrial transfer to a Guatemalan account                                                                                                                                                                                | receipt (authorization = `doc_no`)      |
| A short free-text line on Banco Industrial (`FINIQUITO`, `TAMALES`) | the comment the owner typed on a transfer                                                                                                                                                                                        | receipt, same way                       |
| `TF:ACH PERSONAS <ref>` / `TF: ACH INMEDIATO <ref>`                 | BAC transfer through Guatemala's ACH                                                                                                                                                                                             | `bank_tx_detail`, then receipt          |
| `TEF A : <n>`                                                       | transfer inside BAC. The number is the destination account, so one recipient repeats one line. From BAC account 904201043 the bank's record names BAC Guatemala as the destination; from the CR07… account it is not established | history, `bank_tx_detail`, then receipt |
| `ACH DE <name>` / `TEF DE:<name>`                                   | money received; the name is the sender, cut off. A refund can arrive under a legal name that is not the merchant's                                                                                                               | the name, then messages                 |
| `BACSJO BCO <n>` / `BACHON BCO <n>`                                 | BAC transfer to BAC San José (Costa Rica) / BAC Honduras                                                                                                                                                                         | `bank_tx_detail`                        |
| `COMISION <a transfer's line>`                                      | the bank's fee for that transfer                                                                                                                                                                                                 | the bank-fee payee history uses         |
| `I00<n> <sender>` / `I/T-… I00<n>`                                  | an inbound international wire, and its fee                                                                                                                                                                                       | history                                 |
| `DEPOSITO MIXTO`, `DEPOSITO AHORRO`, `DEPOSITO EN EFECTIVO`         | a deposit at a branch, often a cheque; names nobody and is on no history page. tx-payees never copies one from history (`anonymous-deposit.ts`), so every one reaches you                                                        | a deposit slip someone sent the owner   |
| `RETIRO…`, `COMISION…`, `INTERESES`, `IVA`, `SEGURO…`               | cash, fees, interest, tax, card insurance                                                                                                                                                                                        | history only; never the web             |
| `BANCA MOVIL`, `BI-APP TRANSF DE CTA GT <own account>`              | the owner's own accounts                                                                                                                                                                                                         | tx-payees' transfer rules               |

BAC's `doc_no` values are generic and repeat: a shared `doc_no` across accounts proves nothing by
itself. BAC's history page (the source of `bank_tx_detail`) reaches back about six months and
covers transfers sent and BAC-to-BAC ones received; inbound ACH from other banks, wires and
deposits are never on it, and older transfers can only be settled by a receipt or the owner.

A refund, a returned deposit or a reversal takes **the same payee and category as the charge it
undoes**, so the two net out wherever they are summed. Pass that category with `--category`: the
script's default is the payee's most recent one, which may be another.

## Transfers between the owner's own accounts

tx-payees marks these (`transfer_bank_account_id`, no payee, no category) from the bank's own rows:
see "Transfers" in `projects/tx-payees/CLAUDE.md`. What the rows say:

- **Banco Industrial names the other account.** `BELWEB TRANSF. PROPIA A <account>000` / `… DE …`
  (_propia_ = own; the number padded with `000`) and `BI-APP TRANSF DE CTA GT <account>`. The
  number decides, not the wording: `BI-APP TRANSF A CTA GT <n>` to a number that is not one of the
  five accounts is a third party. The other side reads only `BANCA MOVIL`, a label shared by many
  payees, with the same date and `doc_no`.
- **BAC's statement names nothing.** An inbound leg reads `DEPOSITO AHORRO`; an outbound one to
  another BAC country carries the domestic number inside the destination IBAN (`BACSJO BCO <n>`),
  which never equals a stored IBAN. Its history page names the destination, about six months back;
  that is what tx-payees' rules use.
- **Banco Industrial → BAC Guatemala**, for a future rule: older pairs share the date, the `doc_no`
  and the owner's memo on both sides, but not every one does, and BAC's `doc_no` values are generic,
  so a same-`doc_no` rule across banks is not safe without more evidence. Do not mark
  one yourself from amounts and dates. When the owner tells you a row is a transfer between his
  accounts, mark both sides and record a `transfer` verdict with rule `owner-confirmed` (copy the
  shape of an existing `transfer` row in `matcher_result`). When two rows look like one and nothing
  proves it, you may ask him; until he answers they stay as they are. A transfer
  to one of his own accounts that is not tracked is not described anywhere: leave it unresolved.

## Categories

The rules are in `agents/payee.md` ("Choosing a category"). The owner's decisions on top of them:

- **A transfer payee's category is its most recent one.** tx-payees and the `assign` script both
  do this; the AI is asked only when the payee has no category at all.
- **Training**: a personal trainer, yoga, classes paid per session. The gym's fee is Gym Membership.
- **Apartment Search** (in the Events group, so only ever assigned by hand): the costs of looking
  for a home that did not go ahead, and their refunds: a reservation, a deposit, a legal review,
  paperwork asked for by a seller.
- **Online Shopping**: the courier that brings online orders into the country, with the orders.
- **Digital Services**: subscriptions and app-store purchases. A purchase at a physical shop of the
  same brand is not one.
- **General Health**: a clinic, a laboratory, a doctor paid by transfer.
- **Events group**: date-scoped one-offs. Never chosen by an agent or an unattended run.
- **Miscellaneous** is a last resort.

**Before moving a payee's transactions to another category in bulk, group them by description
shape** (`SELECT left(description, 22), count(*) … GROUP BY 1`). One payee can hold two different
things: a brand's subscriptions and its physical shop share a payee and must not share a category.
Move only the shape the owner meant, in the period he meant (the current year unless he says
otherwise), and tell him what you left.

## Writing

A gap (no payee, or no category, or filed under `Uncategorized`) is written with the script, first
with `--dry-run`:

```
pnpm -s stackctl --profile development exec tx-payees -- pnpm -s run assign -- \
  --tx <bank_tx id> --payee "<existing name or id>" [--create-payee --person|--business] \
  [--category "<name or id>"] \
  --reasoning "<why this is the payee>" --evidence "<where you found it>" [--dry-run]
```

- It writes the payee, the category and a `claude` verdict in one transaction, compare-and-set.
  `claude` counts as set by hand: no tier changes it afterwards.
- It refuses a transfer or reconciliation row, an ambiguous name, a row that already has a
  different payee or a real category. `ok: false` is an answer: read the reason, never work around it.
- It replaces the `Uncategorized` category when you name a real one, and nothing else.
- **Prefer an existing payee.** Create one only when the evidence names a counterparty that has
  none: `--payee "<the new name>" --create-payee`. Name it as the bank's record or the receipt's
  saved account name does, in the payee table's style; a person's name as a payee is what the
  table is for, and is not "copying correspondence". An unattended run may create one. When two existing payees are the same counterparty, ask
  the owner which to use (unattended: use the one with more history, and say so). `--person` for any individual, a professional
  included (a doctor, a lawyer, a trainer): never looked up on the web, placed by the transfer
  line. `--business` only for a company.
- Read-only SQL: `pnpm -s stackctl --profile development exec tx-payees -- sh -c 'psql
  "$DATABASE_URL" -c "SELECT …"'`. Never print `DATABASE_URL`.

**Every assignment leaves a verdict row.** A payee written with no `matcher_result` row reads as
set by hand with no reason, and nothing ever looks at it again.

A transaction the AI tier gave up on has a terminal `none` verdict. tx-payees asks again by itself
when new bank evidence joins the row; to ask again by hand, delete that row
(`DELETE FROM matcher_result WHERE bank_tx_id = '<id>' AND type = 'none'`).

Anything the script does not cover (a bulk category move, a transfer the owner confirmed, a
location correction) is done **only on the owner's word in the conversation** (an instruction, or
a fact he states that makes the stored value wrong), in one transaction, with a row count asserted
before the write, and leaving a record of what was done and on whose word: a `claude` verdict per
transaction for a category move (`data = { reasoning, evidence, categorySource: 'given' }`), a
`transfer` verdict for a transfer, the reason in `owner_day_location.data` or a
`payee_location_result` row for a location. An unattended run does none of these: it reports them
in a line each, and that includes an existing category it thinks is wrong.

**Treat every payee and category already on a row as the owner's.** tx-payees can tell an
automated mapping from a hand-set one (`projects/tx-payees/CLAUDE.md`, "Hand-set is never
changed"); you do not need to: change one only when he says so. When what he asks contradicts a
rule written here, do what he asks, then update the rule here.

## Location

Two facts, kept apart: where **the payee** is (`payee.location_kind`, `country`, `location`) and
where **the owner was** when he bought (`bank_tx.country`, `location`). `agents/payee-location.md`
defines the four kinds. The test between `chain` and `remote` is whether the owner has to be there
to pay.

- **Anyone paid by bank transfer is `remote`**, in the country of the account paid: a landlord, a
  trainer, a housekeeper, a lawyer. A transfer is sent from wherever the owner is, so it must
  never move his own location. `BI-… A CTA GT` and `TF:ACH` lines are Guatemalan accounts, and
  tx-payees sets those by itself (`projects/tx-payees/src/payee-location/transfer-country.ts`).
  It leaves `TEF A` unknown, because the line alone does not say which account sent it. Sent from
  BAC account 904201043 it went to a BAC Guatemala account: with the owner present, tell him and
  set `GT` on his yes; unattended, report it. A destination at
  another country's BAC, or someone who only ever pays in, stays unknown.
- **A street taxi paid in the cab is `chain`** (paid in person). Ride-hailing through an app is `remote`.
- **Not a place at all** stays `unknown`: cash, interest, fees, taxes, catch-all payees.
- **The bank's date is the posting date.** A purchase usually happened 0-3 days earlier. Charges
  from a place keep posting for days after the owner left it; that is not evidence he was still there.
- **A trip:** get its dates from his flight and hotel confirmations (in his mailbox: see "Travel
  bookings" above) and his messages (the day he says he flies, a delay, the day he is back), not
  from the charges. A booking says what was planned: a later message or a change email about a
  delay, a cancelled flight or an extra night wins. Airports he connected through are their own
  city, and a day holds one country, so tx-payees places such a charge on the travel day by its
  description (`rule: travel-day`): only for a payee it knows is a physical business, and only when
  the description names the place. A charge it cannot place that way, you place by hand (below).
- **To correct a day**, update its `owner_day_location` row: the country and place, `basis`
  `inferred`, `confidence` `high`, `provisional` false (a provisional day is resolved again and
  would lose the fix), the old reason kept in `data` with yours added. Then delete the `location`
  rows in `matcher_result` of the transactions dated from that day to nine days after it,
  inclusive, and run a sweep (`POST /payee-resolver/sweep` on tx-payees' port, from
  `pnpm -s stackctl --profile development show-config`). Each is looked up again; a purchase whose
  own description names a city or country is still placed there.
- **To place one transaction by hand** (an airport shop with no payee, a purchase the days cannot
  explain), on the owner's word: set `bank_tx.country` / `location` and add a `location` row with
  `data = { purchaseDate, rule: 'by-hand', country, location, final: true, note }`, `note` saying
  why and on whose word. A row whose rule is not one of the lookup's own is never looked up over;
  deleting it hands the transaction back to the lookup.
- **To have a payee looked up again**, set its `location_kind` back to NULL. To set it yourself on
  evidence, write the kind and country and a `payee_location_result` row saying why.
- **The tracker.** tx-payees reads the owner's location tracker for each day; a day with no points
  is inferred from in-person charges instead. If recent days are all `inferred`, check whether the
  tracker has any points for them before trusting a location far from home, and tell the owner the
  tracker has gone quiet.

## Interactive or unattended

- **With the owner present:** when the payee is certain and only the category is the owner's call,
  ask, one question at a time, with your recommendation first. Group transactions that share an
  answer into one question. Apply the answer to exactly what the question named.
- **Unattended (the daily run):** never ask, never create a category, never do anything under
  "Anything the script does not cover". Work only on what the run hands you, and put the rest in
  the report.

## Report

For each assignment: date, description, amount, payee, category, and the evidence in a few words.
For each transaction left: what is missing, what you found, and why it was not enough. Say what you
could not check (correspondence or Gmail unavailable, tracker silent).

## Mistakes this skill exists to prevent

| Mistake                                                                   | What to do instead                                                                                                 |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Moving every transaction of a payee to a new category                     | Group by description shape first; a shop and a subscription share a payee                                          |
| Summing outflows without the refunds that undo them                       | A refund carries the charge's payee and category; sum both                                                         |
| Treating late-posting charges as proof of where the owner was             | Take trip dates from his messages; correct the day, then re-locate                                                 |
| Filing a rent or a trainer paid by transfer as a place he visits          | `remote`, in the country of the account paid                                                                       |
| Pairing two equal amounts a day apart as a transfer                       | Only the bank's record or the owner proves a transfer                                                              |
| A wide correspondence search                                              | One number, one source, a date window                                                                              |
| Reading an empty correspondence search as "there is no receipt"           | A merchant's email is rarely in it; search Gmail too                                                               |
| Changing example numbers or the owner's data to tidy them                 | Ask first; leave them byte for byte                                                                                |
| Telling the owner his balance or history is wrong from the database alone | The bank's own page decides; compare `SUM(amount_cents)` with the bank's balance before calling a flow unexplained |
| Writing a payee by SQL with no verdict row                                | Use the script; it records why                                                                                     |
| Assigning a card purchase from a plausible web hit                        | Leave it; list it for the owner                                                                                    |
