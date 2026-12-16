import { defineConfig } from 'stackctl';

export default defineConfig({
  infra: {
    'docker-compose': {
      services: {
        db: {
          enabled: ({ profile }) => profile === 'test',
          lifecycle: {
            afterReady: async ({ exec, fresh }) => {
              await exec('pnpm', ['db:migrate'], { cwd: 'projects/db' });
              if (fresh) {
                await exec('pnpm', ['db:seed:test'], { cwd: 'projects/db' });
              }
            },
          },
        },
      },
    },
  },
  // Caddy (~/Dev/personal/workstation) serves https://*.<ROOT_DOMAIN> on 443 and forwards it here;
  // stackctl routes by subdomain, and answers with a status page for a service that is stopped or
  // still starting. No `'*'` route: the web app only accepts its own hostname (Vite's
  // `allowedHosts`), so the bare root domain stays a 404 that lists the hostnames that do exist.
  reverseProxy: {
    port: ({ envs }) => Number(envs.DEV_REVERSE_PROXY_PORT),
    publicAddress: ({ envs }) => ({ domain: envs.ROOT_DOMAIN, scheme: 'https' }),
    routes: [
      { subdomain: 'web', service: 'web' },
      { subdomain: 'scrape-txs', service: 'scrape-txs' },
      { subdomain: 'tx-payees', service: 'tx-payees' },
    ],
  },
  serviceDefaults: { rootDir: 'projects' },
  services: {
    web: {
      port: ({ envs }) => Number(envs.WEB_PORT),
      // A longer probe deadline than the 1500 ms default: the first request makes Vite compile the
      // SSR route, and an aborted probe shows up in the dev server as a dropped connection.
      healthcheck: { url: '/api/health', timeout: 5000 },
      urls: [{ label: 'home', url: '' }],
      // Keep database connections open between page loads (10 minutes, at most 4 of the
      // hosted database's 15): reconnecting
      // costs ~340 ms per query against the hosted database. See projects/db/src/index.ts.
      env: { vars: { DB_POOL_IDLE_TIMEOUT_MS: '600000', DB_POOL_MAX: '4' } },
    },
    'scrape-txs': {
      command: ['start', { watches: false }],
      port: ({ envs }) => Number(envs.SCRAPE_TXS_PORT),
      healthcheck: '/status/health',
      urls: [{ label: 'runs', url: '/scrape/runs' }],
    },
    'tx-payees': {
      command: ['start', { watches: false }],
      port: ({ envs }) => Number(envs.TX_PAYEES_PORT),
      healthcheck: '/status/health',
      urls: [{ label: 'replica', url: '/replica/status' }],
    },
  },
});
