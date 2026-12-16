import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadAgentPrompt, type AgentPromptName } from '~/agent/skill-prompt';

const AGENTS: AgentPromptName[] = [
  'payee',
  'category',
  'payee-location',
  'owner-day',
  'place-field',
];

test('loadAgentPrompt: every agent has instructions in the tx-identify skill', () => {
  for (const name of AGENTS) {
    const text = loadAgentPrompt(name);
    assert.ok(text.length > 400, `${name} is suspiciously short`);
    assert.equal(text, text.trim());
    // A skill file is markdown; none may carry frontmatter or template syntax into a system prompt.
    assert.doesNotMatch(text, /^---/, name);
    assert.doesNotMatch(text, /\$\{|undefined/, name);
  }
});

test('loadAgentPrompt: an agent is never told about what only a Claude session may use', () => {
  for (const name of AGENTS) {
    assert.doesNotMatch(
      loadAgentPrompt(name),
      /correspondence|whatsapp|psql|DATABASE_URL|assign script|stackctl/i,
      name,
    );
  }
});

test('loadAgentPrompt: no agent is shown a run of digits long enough to be an account number', () => {
  // The transfer-line examples are the only long numbers, and they are invented.
  for (const name of AGENTS) {
    const longRuns = loadAgentPrompt(name).match(/\d{11,}/g) ?? [];
    assert.deepEqual(longRuns, [], name);
  }
});

test('the owner’s category rule: a transfer payee’s most recent category is used first', () => {
  assert.match(loadAgentPrompt('payee'), /use the category of its most recent one/);
  assert.match(
    loadAgentPrompt('category'),
    /the\s+service copies the category of its most recent one/,
  );
});

test('a payee paid by bank transfer is remote, in the country of the account paid', () => {
  assert.match(
    loadAgentPrompt('payee-location'),
    /Anyone the owner pays by bank transfer is remote/,
  );
});
