import { QueryClient } from '@tanstack/react-query';
import { createRouter as createTanStackRouter } from '@tanstack/react-router';
import { setupRouterSsrQueryIntegration } from '@tanstack/react-router-ssr-query';
import { NotFound } from '~/components/not-found';
import { routeTree } from './routeTree.gen';

export function getRouter() {
  // One QueryClient per router, so per request on the server (never shared between requests) and
  // one for the life of the tab in the browser.
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        // Transaction history is immutable; refetching on every window focus is pure noise.
        refetchOnWindowFocus: false,
        staleTime: 30_000,
      },
    },
  });

  const router = createTanStackRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
    defaultNotFoundComponent: NotFound,
  });

  // Route loaders fill the query cache on the server; this sends that cache with the HTML and
  // provides the client to the tree, so a page's first paint already has its data.
  setupRouterSsrQueryIntegration({ router, queryClient });

  return router;
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
