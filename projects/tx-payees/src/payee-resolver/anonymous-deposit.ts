/**
 * A statement line that says only that a deposit was made: `DEPOSITO MIXTO`, `DEPOSITO AHORRO`,
 * `DEPOSITO EN EFECTIVO`, `DEPOSITO`. It names no one, so an earlier row with the same line says
 * who that one deposit came from and nothing about this one: the owner's decision of 2026-12-16,
 * after a refund cheque filed under its sender would have filed every later branch deposit there
 * too. Such a line is never copied from history, by the exact tier, a rule or the AI tier; it waits
 * for evidence (the daily run's receipt and message search).
 *
 * Matched in capitals only: the bank writes these in capitals, and a lower-case "deposito" is a
 * comment the owner typed on a transfer, which is copied like his other comments.
 */
export function isAnonymousDeposit(description: string): boolean {
  return /^DEPOSITO(?: (?:MIXTO|AHORRO|EN EFECTIVO))?$/.test(description.trim());
}
