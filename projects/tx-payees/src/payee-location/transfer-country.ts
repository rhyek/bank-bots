/**
 * The country of the bank account a transfer was paid into, read from the statement line alone.
 *
 * A person or business the owner pays by bank transfer has no merchant name or city on the
 * statement, so the payee location agent has nothing to go on; and a private person's name must
 * never reach its web search. But the line itself says which country's banking system carried the
 * money, and that is where the payee is paid:
 *
 * - `BI-APP TRANSF A CTA GT …` / `BI-WEB TRANSF A CTA GT …`: Banco Industrial's own wording, "to
 *   an account in GT".
 * - `TF:ACH PERSONAS …` / `TF: ACH INMEDIATO …` / `ACH DE <name>`: Guatemala's ACH clearing house
 *   (Costa Rica's is SINPE, and its lines never say ACH).
 *
 * Everything else is null, on purpose: `TEF A : …` is a transfer inside BAC and does not say which
 * country's BAC, and a regional transfer names a bank, not where the person lives.
 */
export function transferAccountCountry(description: string): string | null {
  const line = description.trim().toUpperCase();
  if (/^BI-(APP|WEB) TRANSF A CTA GT\b/.test(line)) {
    return 'GT';
  }
  if (/^TF: ?ACH\b/.test(line) || /^ACH DE\b/.test(line)) {
    return 'GT';
  }
  return null;
}
