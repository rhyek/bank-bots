# scrape-txs

The bank scraper, as a service. It has no schedule of its own: the daily Claude scheduled task
(`bank-bots-daily`) calls `POST /scrape`, and anything else can too:

```bash
S=https://scrape-txs.bank-bots-dev.workstation.rhyek.com   # while a stackctl session runs it

# start a scrape of every bank, as one batch (202 with { started, alreadyRunning })
curl -s -X POST $S/scrape

# start a scrape of one bank; with "dryRun": true no transaction is written (bank_tx is untouched)
curl -s -X POST $S/scrape/bacGt -H 'content-type: application/json' \
  -d '{"months": ["2026-09"], "dryRun": true}'

# follow it
curl -s $S/scrape/runs/<runId>
curl -s $S/scrape/runs
```

Bank keys: `bancoIndustrialGt`, `bacGt`, `bacCr`. See `CLAUDE.md`.
