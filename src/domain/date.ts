const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function formatDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function todayISO(now: Date = new Date()): string {
  return formatDate(now);
}

/** 用本地中午构造，规避 DST 与 UTC 解析偏移。 */
export function parseDate(dateStr: string): Date {
  const m = DATE_RE.exec(dateStr);
  if (!m) return new Date(NaN);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
}

export function isValidDate(dateStr: string | undefined | null): boolean {
  if (!dateStr || !DATE_RE.test(dateStr)) return false;
  const d = parseDate(dateStr);
  if (Number.isNaN(d.getTime())) return false;
  return formatDate(d) === dateStr;
}

export function addDays(dateStr: string, days: number): string {
  const d = parseDate(dateStr);
  d.setDate(d.getDate() + days);
  return formatDate(d);
}

/** to - from，单位自然日。 */
export function diffDays(from: string, to: string): number {
  const a = parseDate(from);
  const b = parseDate(to);
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

export function daysBetween(from: string, to: string): number {
  return diffDays(from, to);
}

export function isBefore(a: string, b: string): boolean {
  return a < b;
}

export function daysOverdue(dueDate: string | undefined, today: string): number {
  if (!dueDate || dueDate >= today) return 0;
  return diffDays(dueDate, today);
}

export function formatDateTime(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${formatDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function isoAtLocal(dateStr: string, hour = 12): string {
  const d = parseDate(dateStr);
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
}

export function lastNDates(today: string, n: number): string[] {
  const dates: string[] = [];
  for (let i = n - 1; i >= 0; i -= 1) dates.push(addDays(today, -i));
  return dates;
}

export function weekdayShort(dateStr: string): string {
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][parseDate(dateStr).getDay()];
}

export function compareNullableDate(a: string | undefined, b: string | undefined): number {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}
