import { z } from 'zod';
import { loadAgentPrompt } from '~/agent/skill-prompt';
import { isCountryCode } from '~/owner-location/country';

/** What a description's 5-character city field stands for. A row of `place_field`. */
export interface PlaceEntry {
  field: string;
  /** ISO 3166-1 alpha-2, or null when the field does not name a place. */
  country: string | null;
  /** The place spelled out, e.g. "Guatemala City". */
  place: string | null;
}

/** Shallow on purpose: see the payee matcher's Answer. */
export const PlaceAnswers = z.object({
  fields: z.array(
    z.object({
      field: z.string().describe('The field exactly as given'),
      country: z
        .string()
        .nullable()
        .describe('ISO 3166-1 alpha-2, uppercase; null when the field is not a place'),
      place: z.string().nullable().describe('The place spelled out, e.g. "Guatemala City"'),
    }),
  ),
});

export interface PlaceRequest {
  /** Each field with a few of the descriptions it was read from. */
  fields: { field: string; samples: string[] }[];
}

/**
 * Works out what city fields stand for. An abstract class so it doubles as a Nest injection token;
 * tests substitute a stub.
 */
export abstract class PlaceFieldResolver {
  abstract resolve(request: PlaceRequest): Promise<PlaceEntry[]>;
}

/**
 * Hold a batch of answers to the request: every field asked about exactly once, nothing else, and
 * a real country wherever one is claimed. Anything else throws and nothing is stored.
 */
export function checkPlaceAnswers(fields: string[], answers: PlaceEntry[]): PlaceEntry[] {
  const byField = new Map<string, PlaceEntry>();
  for (const answer of answers) {
    if (!fields.includes(answer.field)) {
      throw new Error(`answered for "${answer.field}", which was not asked about`);
    }
    if (byField.has(answer.field)) {
      throw new Error(`answered for "${answer.field}" twice`);
    }
    const country = answer.country?.trim().toUpperCase() || null;
    if (country !== null && !isCountryCode(country)) {
      throw new Error(`"${answer.field}": "${answer.country}" is not an ISO 3166-1 alpha-2 code`);
    }
    byField.set(answer.field, {
      field: answer.field,
      country,
      place: country === null ? null : answer.place?.trim() || null,
    });
  }
  const omitted = fields.filter((field) => !byField.has(field));
  if (omitted.length > 0) {
    throw new Error(`no answer for ${omitted.map((f) => `"${f}"`).join(', ')}`);
  }
  return fields.map((field) => byField.get(field)!);
}

/**
 * The place resolver's instructions, read from `.claude/skills/tx-identify/agents/place-field.md`: edit them there.
 *
 * What follows is where they came from, not what they say.
 *
 * The field is the last five characters of a 30-character description. In the 2026 history a third
 * of them were not places at all; the ones with digits or punctuation are dropped before this
 * (place-field.ts), which leaves real towns and the names or home towns of online businesses.
 */
export const PLACE_SYSTEM_PROMPT = loadAgentPrompt('place-field');

export function buildPlacePrompt(request: PlaceRequest): string {
  return [
    'Which place is each of these city fields?',
    '',
    ...request.fields.flatMap(({ field, samples }) => [
      `field "${field}", seen in:`,
      ...samples.map((sample) => `  "${sample}"`),
    ]),
  ].join('\n');
}
