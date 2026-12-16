// What `pnpm run assign` may write, decided from what Postgres holds — kept apart from the script so
// it can be specified without a database. The daily scheduled run uses the script to fill the gaps
// tx-payees left, and only with high-certainty matches (design:
// docs/superpowers/specs/2026-12-15-scheduled-claude-run-design.md).

export interface AssignTx {
  id: string;
  payeeId: string | null;
  categoryId: string | null;
  reconcile: boolean;
  transferBankAccountId: string | null;
}

export interface Named {
  id: string;
  name: string;
}

export type AssignPlan =
  | {
      ok: true;
      payeeId: string;
      /** null: create a payee with `createName`. */
      createName: string | null;
      categoryId: string | null;
      categorySource: 'given' | 'payee-last' | 'kept' | 'none';
    }
  | { ok: false; reason: string };

/** One row by exact id, or by name ignoring case and surrounding space; never a guess. */
export function pick(rows: Named[], wanted: string): Named | 'none' | 'ambiguous' {
  const byId = rows.find((r) => r.id === wanted);
  if (byId) {
    return byId;
  }
  const key = wanted.trim().toLowerCase();
  const byName = rows.filter((r) => r.name.trim().toLowerCase() === key);
  if (byName.length > 1) {
    return 'ambiguous';
  }
  return byName[0] ?? 'none';
}

export function planAssignment(input: {
  tx: AssignTx | null;
  payees: Named[];
  categories: Named[];
  payee: string;
  createPayee: boolean;
  category: string | null;
  /**
   * The id of the `Uncategorized` category. A transaction filed there is still a gap for its
   * category: a category named with evidence may replace it (and nothing else may be replaced).
   */
  uncategorizedId?: string | null;
  /** The category of the payee's most recent categorized transaction, other than this one. */
  payeeLastCategoryId: (payeeId: string) => string | null;
}): AssignPlan {
  const { tx } = input;
  if (!tx) {
    return { ok: false, reason: 'no such transaction' };
  }
  if (tx.reconcile) {
    return { ok: false, reason: 'a reconciliation row never gets a payee' };
  }
  if (tx.transferBankAccountId) {
    return { ok: false, reason: 'a transfer between tracked accounts never gets a payee' };
  }

  const found = pick(input.payees, input.payee);
  if (found === 'ambiguous') {
    return { ok: false, reason: `more than one payee is named "${input.payee}"; pass its id` };
  }
  if (found === 'none' && !input.createPayee) {
    return { ok: false, reason: `no payee "${input.payee}" (pass --create-payee to create it)` };
  }
  if (found !== 'none' && input.createPayee) {
    return { ok: false, reason: `payee "${found.name}" already exists; drop --create-payee` };
  }
  const payeeId = found === 'none' ? null : found.id;

  // Only gaps are filled: no payee yet, or this very payee with no category.
  if (tx.payeeId !== null && tx.payeeId !== payeeId) {
    return { ok: false, reason: 'the transaction already has a different payee' };
  }
  const filedUncategorized =
    tx.categoryId !== null && tx.categoryId === (input.uncategorizedId ?? null);
  if (tx.payeeId !== null && tx.categoryId !== null && !(filedUncategorized && input.category)) {
    return { ok: false, reason: 'the transaction already has a payee and a category' };
  }

  let categoryId: string | null = null;
  let categorySource: 'given' | 'payee-last' | 'kept' | 'none' = 'none';
  if (tx.categoryId !== null && !(filedUncategorized && input.category !== null)) {
    // A category already there (set by hand, with no payee) stays; never replaced by another.
    if (input.category !== null) {
      const cat = pick(input.categories, input.category);
      if (typeof cat !== 'object' || cat.id !== tx.categoryId) {
        return { ok: false, reason: 'the transaction already has a different category' };
      }
    }
    categoryId = tx.categoryId;
    categorySource = 'kept';
  } else if (input.category !== null) {
    const cat = pick(input.categories, input.category);
    if (cat === 'none' || cat === 'ambiguous') {
      return {
        ok: false,
        reason: `category "${input.category}" is ${cat === 'none' ? 'unknown' : 'ambiguous; pass its id'}`,
      };
    }
    categoryId = cat.id;
    categorySource = 'given';
  } else if (payeeId !== null) {
    categoryId = input.payeeLastCategoryId(payeeId);
    categorySource = categoryId ? 'payee-last' : 'none';
  }
  if (tx.payeeId !== null && categoryId === null) {
    return { ok: false, reason: 'nothing to write: the payee is set and no category was found' };
  }

  return {
    ok: true,
    payeeId: payeeId ?? '',
    createName: payeeId === null ? input.payee.trim() : null,
    categoryId,
    categorySource,
  };
}
