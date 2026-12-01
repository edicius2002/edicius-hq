export function FareHistoryStatus({
  loading = false,
  error,
}: {
  loading?: boolean;
  error?: Error | null;
}) {
  if (loading) return <p role="status">Loading saved fares…</p>;
  if (!error) return null;
  return <p role="alert">Could not load saved fares.</p>;
}
