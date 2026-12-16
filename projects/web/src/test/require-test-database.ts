// Loaded before every test file (vitest.config.ts `setupFiles`).
//
// These tests write to the database, and assert figures that only the test seed has
// (projects/db/seed/test-data.ts). So they run in the test profile, against the local test database, or
// not at all — never against the real one, which is what DATABASE_URL means in the development profile.
//
//   pnpm stackctl --profile test infra up            # start it, migrate (and seed it if new)
//   pnpm stackctl --profile test run web test
const profile = process.env.STACKCTL_PROFILE;
const host = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).hostname : undefined;

if (profile !== 'test' || (host !== 'localhost' && host !== '127.0.0.1')) {
  throw new Error(
    `The web tests only run against the local test database ` +
      `(STACKCTL_PROFILE=${profile ?? 'unset'}, database host ${host ?? 'unset'}). Run them with:\n` +
      `  pnpm stackctl --profile test infra up && pnpm stackctl --profile test run web test`,
  );
}
