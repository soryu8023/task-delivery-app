export interface Clock {
  now(): Date;
  nowIso(): string;
  /** 固定/注入时钟专用：测试中推进时间，禁止依赖真实等待。 */
  advance(ms: number): void;
}

export function createClock(fakeNow?: string): Clock {
  let fixed = fakeNow ? new Date(fakeNow) : null;
  return {
    now: () => (fixed ? new Date(fixed.getTime()) : new Date()),
    nowIso() {
      return this.now().toISOString();
    },
    advance(ms: number) {
      if (!fixed) throw new Error('只有固定时钟可以推进；请设置 FAKE_NOW 或注入 Clock');
      fixed = new Date(fixed.getTime() + ms);
    },
  };
}

export function todayFor(timezone: string, at: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/** 以 UTC 00:00 为锚做日历加减，避免 DST 影响。 */
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** b - a 的自然日差。 */
export function diffDays(a: string, b: string): number {
  const da = Date.parse(`${a}T00:00:00.000Z`);
  const db = Date.parse(`${b}T00:00:00.000Z`);
  return Math.round((db - da) / 86400000);
}

export function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function addHours(iso: string, hours: number): string {
  return new Date(Date.parse(iso) + hours * 3600_000).toISOString();
}

export function addMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}

export function isAfter(a: string, b: string): boolean {
  return Date.parse(a) > Date.parse(b);
}
