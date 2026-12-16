import {
  bankTx as pgBankTx,
  bankTxDetail as pgBankTxDetail,
  category as pgCategory,
  categoryGroup as pgCategoryGroup,
  matcherResult as pgMatcherResult,
  matchingRule as pgMatchingRule,
  payee as pgPayee,
  count as pgCount,
  db as pgDb,
  eq as pgEq,
  gte as pgGte,
} from '@bank-bots/db';
import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { StructuredLoggerService } from '@rhyek/nestjs-utils';
import { eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { Client, type Notification } from 'pg';
import { AppEvents } from '~/events/app-events';
import { ReplicaDb } from '~/replica-db/replica-db.service';
import {
  bankTx as liteBankTx,
  bankTxDetail as liteBankTxDetail,
  category as liteCategory,
  categoryGroup as liteCategoryGroup,
  matcherResult as liteMatcherResult,
  matchingRule as liteMatchingRule,
  payee as litePayee,
} from '~/replica-db/replica-schema';
import { ListenerHeartbeat } from '~/replica-sync/listener-heartbeat';

const CHANNEL = 'replica_events';
const MAX_RECONNECT_MS = 30_000;
const UPSERT_CHUNK = 200;

// A LISTEN connection only ever reads, so a silently dropped socket is invisible until we write to
// it. These probe it on a cadence well under any idle timeout (AWS recommends a TCP keepalive of
// ≤200s; the Supabase pooler in front of this reaps idle connections sooner), which both keeps the
// connection warm and, via listener-heartbeat.ts, surfaces a death that no `error` event reports.
const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_PROBE_TIMEOUT_MS = 10_000;
// TCP keepalive is the cheaper, coarser second layer under the heartbeat — it lets the OS notice a
// dead peer even between probes. Not sufficient on its own (node-postgres#2362), hence both.
const KEEPALIVE_INITIAL_DELAY_MS = 30_000;

// A replicated table: its Postgres source (@bank-bots/db) + SQLite mirror. Every replicated id is
// text (bank_tx is a uuidv7; payee/category are the YNAB uuids), so the notify payload's id needs no
// casting before it's used as a key.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Descriptor = { name: string; pg: any; lite: any };

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

@Injectable()
export class ReplicaSync implements OnApplicationBootstrap, OnModuleDestroy {
  private client: Client | null = null;
  private heartbeat: ListenerHeartbeat | null = null;
  private shuttingDown = false;
  private syncing = false;
  private reconnectScheduled = false;
  private reconnectMs = 1_000;
  private startupSyncEmitted = false;

  // Dependency order: payee + category before bank_tx (which references them), bank_tx_detail after
  // bank_tx (it is joined to it), and matcher_result last since it references bank_tx, payee,
  // category and matching_rule.
  private readonly tables: Descriptor[] = [
    { name: 'payee', pg: pgPayee, lite: litePayee },
    { name: 'category_group', pg: pgCategoryGroup, lite: liteCategoryGroup },
    { name: 'category', pg: pgCategory, lite: liteCategory },
    { name: 'bank_tx', pg: pgBankTx, lite: liteBankTx },
    { name: 'bank_tx_detail', pg: pgBankTxDetail, lite: liteBankTxDetail },
    { name: 'matching_rule', pg: pgMatchingRule, lite: liteMatchingRule },
    { name: 'matcher_result', pg: pgMatcherResult, lite: liteMatcherResult },
  ];
  private readonly byName = new Map(this.tables.map((t) => [t.name, t]));

  constructor(
    private readonly replica: ReplicaDb,
    private readonly events: AppEvents,
    private readonly logger: StructuredLoggerService,
  ) {}

  // Kicked off in the background so a slow first-ever sync (the initial full pull can be large over a
  // slow link) never blocks the app from listening. The listener is connected first, then the delta
  // sync runs; either failing schedules a retry.
  onApplicationBootstrap() {
    void this.start();
  }

  async onModuleDestroy() {
    this.shuttingDown = true;
    this.heartbeat?.stop();
    this.heartbeat = null;
    await this.client?.end().catch(() => undefined);
  }

  private async start() {
    if (this.shuttingDown) {
      return;
    }
    try {
      await this.connectListener(); // LISTEN before syncing so events during the snapshot aren't lost
      await this.deltaSync();
    } catch (err) {
      this.scheduleReconnect(err as Error);
    }
  }

  // ---------- delta sync (boot + reconnect catch-up) ----------

  private async deltaSync() {
    // never overlap an initial sync with a reconnect-triggered one
    if (this.syncing) {
      return;
    }
    this.syncing = true;
    try {
      for (const t of this.tables) {
        const upserts = await this.syncUpserts(t);
        const deletes = await this.syncDeletes(t);
        this.logger.info({ table: t.name, upserts, deletes }, 'replica table synced');
      }
      // Announced only once the replica is fully populated — a subscriber reading partial history
      // would copy from an incomplete source. A failed sync throws before reaching here, so this
      // fires on the first sync that actually succeeds, and the flag keeps reconnect-triggered
      // syncs from re-announcing startup.
      if (!this.startupSyncEmitted) {
        this.startupSyncEmitted = true;
        void this.events.emit('replica-sync.startup-sync-finished');
      } else {
        // A catch-up after a reconnect. It emits no row-persisted for what it pulled, so a
        // consumer that reacts to rows (payee-resolver) has to sweep to see them.
        void this.events.emit('replica-sync.resync-finished');
      }
    } finally {
      this.syncing = false;
    }
  }

  /** Pull rows changed since our watermark (minus a margin) and upsert them into SQLite. */
  private async syncUpserts(t: Descriptor): Promise<number> {
    // Watermark = the newest updated_at we already hold. `>=`, not `>`: rows that share the max are
    // NOT necessarily all stored. One UPDATE stamps every row it touches with the same now(), and
    // their notifications are applied one at a time, so a process stopped partway through holds
    // some of the batch — whose timestamp is then the watermark. A strict `>` skipped the rest for
    // good: clearing 41 payees and restarting left 40 of them stale (2026-10-04). Re-pulling the
    // rows tied at the max costs a few idempotent upserts per boot. Real-time NOTIFY covers
    // changes; the boot delta only catches offline ones.
    const watermark = this.replica.db
      .select({ m: sql<string | null>`max(${t.lite.updatedAt})` })
      .from(t.lite)
      .get()?.m;
    const rows = watermark
      ? await pgDb.select().from(t.pg).where(pgGte(t.pg.updatedAt, watermark))
      : await pgDb.select().from(t.pg);
    if (rows.length === 0) {
      return 0;
    }
    const set = this.excludedSet(t.lite);
    this.replica.raw.transaction(() => {
      for (const c of chunk(rows, UPSERT_CHUNK)) {
        this.replica.db
          .insert(t.lite)
          .values(c)
          .onConflictDoUpdate({ target: t.lite.id, set })
          .run();
      }
    })();
    return rows.length;
  }

  /**
   * Remove rows deleted in Postgres while offline. After upserts, SQLite is a superset of PG, so
   * equal row counts mean no deletions — skip the (relatively expensive) all-ids fetch. Only when the
   * counts differ do we pull PG's ids and delete the SQLite rows that are no longer present.
   */
  private async syncDeletes(t: Descriptor): Promise<number> {
    const pgCountVal = (await pgDb.select({ c: pgCount() }).from(t.pg))[0].c;
    const liteCountVal =
      this.replica.db
        .select({ c: sql<number>`count(*)` })
        .from(t.lite)
        .get()?.c ?? 0;
    if (pgCountVal === liteCountVal) {
      return 0;
    }

    const pgIds = new Set((await pgDb.select({ id: t.pg.id }).from(t.pg)).map((r) => r.id));
    const liteIds = this.replica.db
      .select({ id: t.lite.id })
      .from(t.lite)
      .all()
      .map((r) => r.id as string | number);
    const toDelete = liteIds.filter((id) => !pgIds.has(id));
    if (toDelete.length === 0) {
      return 0;
    }
    this.replica.raw.transaction(() => {
      for (const c of chunk(toDelete, UPSERT_CHUNK)) {
        this.replica.db.delete(t.lite).where(inArray(t.lite.id, c)).run();
      }
    })();
    return toDelete.length;
  }

  /** `SET col = excluded.col` for every column except the primary key. */
  private excludedSet(liteTable: Descriptor['lite']): Record<string, unknown> {
    const set: Record<string, unknown> = {};
    for (const [key, col] of Object.entries(getTableColumns(liteTable))) {
      if (key === 'id') {
        continue;
      }
      set[key] = sql`excluded.${sql.identifier((col as { name: string }).name)}`;
    }
    return set;
  }

  // ---------- realtime (LISTEN/NOTIFY) ----------

  private async connectListener() {
    const client = new Client({
      connectionString: process.env.DATABASE_URL,
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
    });
    client.on('notification', (msg) => void this.onNotification(msg));
    client.on('error', (err) => this.scheduleReconnect(err));
    await client.connect();
    await client.query(`LISTEN ${CHANNEL}`);
    this.client = client;
    this.reconnectMs = 1_000;
    this.startHeartbeat(client);
    this.logger.info({ channel: CHANNEL }, 'listening for replica events');
  }

  // Probe this specific client, so a beat that fires mid-reconnect can never accidentally query a
  // newer connection. A failed probe routes into the same reconnect path as an `error` event —
  // scheduleReconnect is idempotent (one pending timer), so the two racing is harmless.
  private startHeartbeat(client: Client) {
    this.heartbeat?.stop();
    this.heartbeat = new ListenerHeartbeat({
      intervalMs: HEARTBEAT_INTERVAL_MS,
      probeTimeoutMs: HEARTBEAT_PROBE_TIMEOUT_MS,
      probe: () => client.query('SELECT 1'),
      onDead: (err) => this.scheduleReconnect(new Error(`heartbeat failed: ${err.message}`)),
    });
    this.heartbeat.start();
  }

  private scheduleReconnect(err: Error) {
    // one pending timer at a time
    if (this.shuttingDown || this.reconnectScheduled) {
      return;
    }
    this.reconnectScheduled = true;
    this.logger.warn(
      { error: err, reconnectMs: this.reconnectMs },
      'replica listener down; reconnecting',
    );
    this.heartbeat?.stop();
    this.heartbeat = null;
    void this.client?.end().catch(() => undefined);
    this.client = null;
    const delay = this.reconnectMs;
    this.reconnectMs = Math.min(this.reconnectMs * 2, MAX_RECONNECT_MS);
    setTimeout(() => void this.reconnect(), delay);
  }

  private async reconnect() {
    this.reconnectScheduled = false;
    if (this.shuttingDown) {
      return;
    }
    try {
      await this.connectListener();
      await this.deltaSync(); // close any gap from the disconnect window
    } catch (err) {
      this.scheduleReconnect(err as Error);
    }
  }

  private async onNotification(msg: Notification) {
    if (msg.channel !== CHANNEL || !msg.payload) {
      return;
    }
    let evt: { table: string; op: string; id: string };
    try {
      evt = JSON.parse(msg.payload);
    } catch {
      this.logger.warn({ payload: msg.payload }, 'bad notification payload');
      return;
    }
    if (process.env.TX_DEBUG_BARRIER) {
      this.logger.info({ op: evt.op, table: evt.table, id: evt.id }, 'notification received');
    }
    const t = this.byName.get(evt.table);
    if (!t) {
      if (process.env.TX_DEBUG_BARRIER) {
        this.logger.warn({ table: evt.table }, 'notification dropped: no descriptor for its table');
      }
      return;
    }
    const id = evt.id;
    try {
      if (evt.op === 'delete') {
        this.replica.db.delete(t.lite).where(eq(t.lite.id, id)).run();
        void this.events.emit('replica-sync.row-persisted', { table: evt.table, op: 'delete', id });
      } else {
        const [row] = await pgDb.select().from(t.pg).where(pgEq(t.pg.id, id));
        // already gone; a delete event will follow
        if (!row) {
          return;
        }
        this.replica.db
          .insert(t.lite)
          .values(row)
          .onConflictDoUpdate({ target: t.lite.id, set: this.excludedSet(t.lite) })
          .run();
        // Emitted only after the SQLite write, so an awaiting writer can treat this as proof the
        // replica reflects the row. It reports what happened and nothing more — deciding whether an
        // insert means "fresh work" is the consumer's business, not replica-sync's.
        void this.events.emit('replica-sync.row-persisted', {
          table: evt.table,
          op: evt.op === 'insert' ? 'insert' : 'update',
          id,
        });
      }
    } catch (err) {
      this.logger.error(
        { error: err as Error, op: evt.op, table: evt.table, id: evt.id },
        'could not apply notification',
      );
    }
  }
}
