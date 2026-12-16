import { loadAgentPrompt } from '~/agent/skill-prompt';
import { countryName } from '~/owner-location/country';
import type { PayeeLocationInput } from '~/payee-location/payee-location-matcher';

/**
 * The payee location matcher's instructions, read from `.claude/skills/tx-identify/agents/payee-location.md`: edit them there.
 *
 * What follows is where they came from, not what they say.
 *
 * The four kinds and what each stores are the data model of
 * docs/superpowers/specs/2026-10-04-owner-and-payee-location-design.md. The reading of the
 * description fields is the same one the payee matcher's prompt carries, and rests on the same
 * 2026-07-19 pass over the history.
 *
 * "The test is whether the owner has to be there" was added after the first backfill filed phone
 * companies, an insurer and a gym under `chain`. The kind decides how a purchase is located: a
 * `local` or `chain` payee is taken to be paid in person, so its charge is placed on the last day
 * the owner was in its country. A phone bill that posted during a trip to Costa Rica was moved back
 * to Guatemala that way, when the owner was in Costa Rica.
 *
 * "Judge that from what the brand is" came from the same backfill: Subway, H&M and Old Navy were
 * filed as Guatemalan chains because the owner's charges were, The North Face as Costa Rican, and
 * McDonald's and Starbucks as remote with a US head office. A brand found in many countries is now
 * a chain with no country, and each purchase is placed by its own description (see locateTx).
 */
export const PAYEE_LOCATION_SYSTEM_PROMPT = loadAgentPrompt('payee-location');

function usd(amountCents: number): string {
  return `${(amountCents / 100).toFixed(2)} USD`;
}

/** The payee under consideration, with its evidence. Descriptions keep their padding. */
export function buildPayeeLocationPrompt(input: PayeeLocationInput): string {
  const { trigger } = input;
  const owner = trigger.ownerCountry
    ? [trigger.ownerLocation, `${countryName(trigger.ownerCountry)} (${trigger.ownerCountry})`]
        .filter(Boolean)
        .join(', ')
    : 'not known';
  const span = input.firstDate ? `, ${input.firstDate} to ${input.lastDate}` : '';
  return [
    'Where is this payee?',
    '',
    `payee: "${input.name}"`,
    `transactions: ${input.txCount}${span}`,
    '',
    'statement descriptions (verbatim, padding preserved; most recent first):',
    ...input.samples.map((s) => `  ${s.date}  "${s.description}"  ${usd(s.amountCents)}`),
    '',
    'place fields across all of its transactions:',
    ...input.placeFields.map((p) => `  ${p.field}: ${p.count}`),
    '',
    `the transaction that prompted this lookup: ${trigger.date} "${trigger.description}"`,
    `where the owner was when it was bought: ${owner}`,
  ].join('\n');
}
