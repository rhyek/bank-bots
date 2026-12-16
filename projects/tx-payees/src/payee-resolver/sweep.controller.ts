import { db as pgDb, sql as pgSql } from '@bank-bots/db';
import {
  BadRequestException,
  ConflictException,
  Controller,
  HttpCode,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { PayeeResolver, SweepInProgress } from '~/payee-resolver/payee-resolver.service';

const querySchema = z.object({
  /** Report unresolved transactions dated on or after this day (default 2026-01-01). */
  since: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .default('2026-01-01'),
  /**
   * Count verdicts written since this moment (ISO 8601) rather than since the sweep began:
   * tx-payees processes rows as the scrape persists them, so most of a day's verdicts come before.
   */
  decidedSince: z.iso.datetime({ offset: true }).optional(),
});

/**
 * `POST /payee-resolver/sweep[?since=YYYY-MM-DD]`: runs a sweep, waits until the queue is empty,
 * and answers with what it decided and what is still unresolved. The daily scheduled run calls it
 * after the scrape; its report is what the run's review works from. Read from Postgres, the source
 * of truth.
 */
@Controller('payee-resolver')
export class SweepController {
  constructor(private readonly resolver: PayeeResolver) {}

  @Post('sweep')
  @HttpCode(200)
  async sweep(@Query() query: unknown) {
    const parsed = querySchema.safeParse(query ?? {});
    if (!parsed.success) {
      throw new BadRequestException('since must be YYYY-MM-DD; decidedSince an ISO 8601 time');
    }
    const { since, decidedSince } = parsed.data;
    const startedAt = new Date().toISOString();
    try {
      await this.resolver.runSweep();
    } catch (error) {
      if (error instanceof SweepInProgress) {
        throw new ConflictException(error.message);
      }
      throw error;
    }
    const finishedAt = new Date().toISOString();

    const decided = await pgDb.execute<{ type: string; count: number }>(pgSql`
      SELECT type, count(*)::int AS count FROM matcher_result
      WHERE created_at >= ${decidedSince ?? startedAt} AND type <> 'location'
      GROUP BY type ORDER BY type`);

    // Still needing a person (or the scheduled run's review): no payee and not a transfer, or a
    // payee with no category. Reconciliation rows never get a payee.
    const unresolved = await pgDb.execute<{
      id: string;
      account: string;
      date: string;
      description: string;
      amount: number;
      payee: string | null;
      missing: 'payee' | 'category';
      lastVerdict: string | null;
      createdAt: string;
    }>(pgSql`
      SELECT t.id, a.account_number AS account, t.date::text AS date, t.description,
             t.amount_cents / 100.0 AS amount, p.name AS payee,
             CASE WHEN t.payee_id IS NULL THEN 'payee' ELSE 'category' END AS missing,
             (SELECT m.type FROM matcher_result m
               WHERE m.bank_tx_id = t.id AND m.type NOT IN ('location', 'transfer')
               ORDER BY m.created_at DESC LIMIT 1) AS "lastVerdict",
             t.created_at AS "createdAt"
      FROM bank_tx t
      JOIN bank_account a ON a.id = t.bank_account_id
      LEFT JOIN payee p ON p.id = t.payee_id
      WHERE t.date >= ${since} AND NOT t.reconcile AND t.transfer_bank_account_id IS NULL
        AND (t.payee_id IS NULL OR t.category_id IS NULL)
      ORDER BY t.date, t.id`);

    return {
      startedAt,
      finishedAt,
      decidedSince: decidedSince ?? startedAt,
      decided: Object.fromEntries(decided.rows.map((r) => [r.type, r.count])),
      unresolved: unresolved.rows.map((r) => ({
        ...r,
        amount: Number(r.amount),
        createdAt: new Date(r.createdAt).toISOString(),
      })),
    };
  }
}
