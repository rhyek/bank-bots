import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The agents' instructions live in the repo's `tx-identify` skill, not in this package.
 *
 * One place holds every rule about identifying a transaction: the same files instruct these
 * embedded agents, a Claude session using the skill, and the daily scheduled run. Edit a rule
 * there (`.claude/skills/tx-identify/agents/<name>.md`) and restart the service.
 *
 * The files are read from disk by this package, never loaded by the Agent SDK: runStructuredAgent
 * keeps `settingSources: []`, so an agent sees exactly the file named here and nothing else of the
 * skill (in particular, none of what SKILL.md tells a Claude session about the owner's
 * correspondence or the database).
 */
const AGENTS_DIR = join(import.meta.dirname, '../../../../.claude/skills/tx-identify/agents');

export type AgentPromptName = 'payee' | 'category' | 'payee-location' | 'owner-day' | 'place-field';

/**
 * Read one agent's instructions. Throws at import time when the file is missing or empty, so a
 * moved skill stops the service at boot instead of running an agent with no instructions.
 */
export function loadAgentPrompt(name: AgentPromptName): string {
  const path = join(AGENTS_DIR, `${name}.md`);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`tx-identify skill: cannot read ${path}`, { cause: error });
  }
  text = text.trim();
  if (text === '') {
    throw new Error(`tx-identify skill: ${path} is empty`);
  }
  return text;
}
