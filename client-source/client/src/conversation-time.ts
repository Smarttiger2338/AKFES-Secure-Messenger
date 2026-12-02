const time = new Intl.DateTimeFormat("ko-KR", { hour: "numeric", minute: "2-digit" });
const weekday = new Intl.DateTimeFormat("ko-KR", { weekday: "short" });
const monthDay = new Intl.DateTimeFormat("ko-KR", { month: "short", day: "numeric" });
const calendarDate = new Intl.DateTimeFormat("ko-KR", { year: "numeric", month: "short", day: "numeric" });
const timelineDate = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric", month: "long", day: "numeric", weekday: "long",
});

function parsedDate(value?: string | null) {
  if (!value) return null;
  // Older servers returned a UTC timestamp without the zone suffix.
  const utc = /(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : value + "Z";
  const date = new Date(utc);
  return Number.isFinite(date.getTime()) ? date : null;
}

// Compare local calendar days even when a daylight-saving change makes one shorter or longer.
function dayNumber(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

export function withinAuthorRun(value: string | null, previous?: string | null) {
  const current = parsedDate(value);
  const prior = parsedDate(previous);
  if (!current || !prior || dayNumber(current) !== dayNumber(prior)) return false;
  const gap = current.getTime() - prior.getTime();
  return gap >= 0 && gap < 5 * 60_000;
}

export function formatTime(value: string | null) {
  const date = parsedDate(value);
  return date ? time.format(date) : "";
}

export function formatConversationTime(value: string, now = new Date()) {
  const date = parsedDate(value);
  if (!date) return "";
  const daysAgo = dayNumber(now) - dayNumber(date);
  if (daysAgo === 0) return time.format(date);
  if (daysAgo === 1) return "어제";
  if (daysAgo > 1 && daysAgo < 7) return weekday.format(date);
  return (date.getFullYear() === now.getFullYear() ? monthDay : calendarDate).format(date);
}

export function calendarDayLabel(value: string | null, previous?: string | null) {
  const date = parsedDate(value);
  if (!date) return "";
  const prior = parsedDate(previous);
  return prior && dayNumber(prior) === dayNumber(date) ? "" : timelineDate.format(date);
}
