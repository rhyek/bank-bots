import { createFileRoute, Outlet } from '@tanstack/react-router';
import { AppShell } from '~/components/layout/app-shell';
import { accountsQueryOptions, unmatchedCountQueryOptions } from '~/lib/queries';

// The sidebar's data (accounts, the unmatched badge), loaded with the page so the shell never
// paints as skeletons. Every page under this layout gets it; each adds its own in its loader.
export const Route = createFileRoute('/_app')({
  component: AppLayout,
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.ensureQueryData(accountsQueryOptions()),
      queryClient.ensureQueryData(unmatchedCountQueryOptions()),
    ]),
});

function AppLayout() {
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}
