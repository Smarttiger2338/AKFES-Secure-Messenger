// PostgreSQL and SQLite can report six fractional digits. Date alone drops
// the last three, which can put two distinct messages at the same position.
function microseconds(iso: string): number {
  const utc = /(?:Z|[+-]\d\d:\d\d)$/i.test(iso) ? iso : iso + "Z";
  const fraction = /\.(\d+)/.exec(iso)?.[1] ?? "";
  return Date.parse(utc) * 1000 + Number(fraction.padEnd(6, "0").slice(3, 6));
}

export function compareMessagePositions(aTime: string, aId: string, bTime: string, bId: string): number {
  const difference = microseconds(aTime) - microseconds(bTime);
  return difference === 0 ? (aId < bId ? -1 : aId > bId ? 1 : 0) : difference;
}

export function receiptCoversMessage(readAt: string | null, readId: string | null | undefined,
                                     createdAt: string | null, logicalId: string): boolean {
  if (!readAt || !createdAt) return false;
  // Older read receipts include every message at their timestamp.
  return compareMessagePositions(readAt, readId || logicalId, createdAt, logicalId) >= 0;
}
