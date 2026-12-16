// Every tracked account is USD (bank_account.currency is 'USD' on every row), so the currency is
// fixed here rather than threaded through every call site.
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

/** Integer cents → "$1,234.56". Division by 100 happens here and nowhere else. */
export function formatCents(cents: number): string {
  return usd.format(cents / 100);
}

/** "2026-07-11" → "Jul 11, 2026". Input is a plain date string, never a Date, to dodge timezones. */
export function formatDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

/** How long ago an instant was: "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function formatAgo(isoInstant: string, now = new Date()): string {
  const minutes = Math.max(0, Math.round((now.getTime() - new Date(isoInstant).getTime()) / 60000));
  if (minutes < 2) {
    return 'just now';
  }
  if (minutes < 60) {
    return `${minutes} minutes ago`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 48) {
    return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  }
  return `${Math.round(hours / 24)} days ago`;
}
