import { ignorePatterns, oxfmtConfig } from '@rhyek/oxc-config/oxfmt';
import { defineConfig } from 'oxfmt';

export default defineConfig({
  ...oxfmtConfig,
  ignorePatterns: [
    ...ignorePatterns,
    // Build output.
    '**/dist/**',
    '**/build/**',
    // Generated — never hand-formatted.
    '**/lib/db/codegen.d.ts',
    'projects/web/src/routeTree.gen.ts',
    // drizzle-kit output.
    'projects/db/drizzle/**',
    // tx-payees' agents get these files verbatim as their system prompts; their examples rely on
    // column alignment that formatting would collapse.
    '.claude/skills/tx-identify/agents/**',
    // Vendored shadcn/ui CLI output, kept as the CLI writes it.
    'projects/web/src/components/ui/**',
  ],
});
