CREATE TABLE "bank_tx_detail" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"source" text NOT NULL,
	"reference" text NOT NULL,
	"direction" text NOT NULL,
	"date" date NOT NULL,
	"occurred_at" timestamp with time zone,
	"amount_cents" bigint NOT NULL,
	"status" text,
	"transfer_type" text,
	"counterparty_name" text,
	"counterparty_bank" text,
	"counterparty_account" text,
	"counterparty_account_id" text,
	"memo" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"evidence_hash" text NOT NULL,
	"detail_fetched_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bank_tx_detail_read" (
	"bank_account_id" uuid NOT NULL,
	"source" text NOT NULL,
	"last_complete_date" date NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_tx_detail_read_bank_account_id_source_pk" PRIMARY KEY("bank_account_id","source")
);
--> statement-breakpoint
ALTER TABLE "bank_tx_detail" ADD CONSTRAINT "bank_tx_detail_bank_account_id_bank_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "public"."bank_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_tx_detail_read" ADD CONSTRAINT "bank_tx_detail_read_bank_account_id_bank_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "public"."bank_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bank_tx_detail_unique_cols" ON "bank_tx_detail" USING btree ("bank_account_id","source","reference","date","amount_cents");--> statement-breakpoint
CREATE INDEX "bank_tx_detail_account_reference_idx" ON "bank_tx_detail" USING btree ("bank_account_id","reference");--> statement-breakpoint
-- Hand-added (drizzle-kit does not generate triggers): updated_at on both tables, and the replica
-- notification on bank_tx_detail only. bank_tx_detail_read has no `id` column, and replica_notify()
-- reads NEW.id, so that trigger there would abort its first write; it is not replicated anyway.
CREATE OR REPLACE TRIGGER trg_set_updated_at BEFORE INSERT OR UPDATE ON "bank_tx_detail"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_set_updated_at BEFORE INSERT OR UPDATE ON "bank_tx_detail_read"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_replica_notify AFTER INSERT OR UPDATE OR DELETE ON "bank_tx_detail"
  FOR EACH ROW EXECUTE FUNCTION replica_notify();
