import { loadAgentPrompt } from '~/agent/skill-prompt';

/**
 * The day location resolver's instructions, read from `.claude/skills/tx-identify/agents/owner-day.md`: edit them there.
 *
 * What follows is where they came from, not what they say.
 *
 * Every claim about the evidence comes from comparing the owner's 2026 location history with their
 * card charges on 2026-10-04 (see docs/superpowers/specs/2026-10-04-owner-and-payee-location-design.md):
 *
 * - The tracker's history before 2026-08 is a Google Timeline import that pads a day it has no data
 *   for with copies of its last known coordinate. It placed the owner in San José on 2026-01-08..28
 *   and 2026-05-03..07 while their card was in daily in-person use in Guatemala City.
 * - Costa Rican shops were dated 2-3 days after the owner had left the country: the bank's date is
 *   the posting date.
 * - Of the 2026 descriptions with a 5-character "city" field, a third hold something else: a phone
 *   number, a URL, or an online brand's own name or home town. The digits and punctuation are
 *   filtered out before the agent sees them (place-field.ts); the brand fragments cannot be, so the
 *   prompt names them.
 */
export const DAY_SYSTEM_PROMPT = loadAgentPrompt('owner-day');

/** The run's evidence, followed by the exact days to answer for. */
export function buildDayPrompt(dates: string[], evidence: string): string {
  return [
    evidence,
    '',
    `Answer for each of these ${dates.length} days, exactly once each:`,
    dates.join(', '),
  ].join('\n');
}
