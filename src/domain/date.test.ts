import { addDays, daysOverdue, diffDays, formatDate, isValidDate, parseDate, todayISO } from './date';

describe('日期与本地时区', () => {
  it('解析 date-only 为本地中午并跨月/年', () => {
    const d = parseDate('2026-12-31');
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(11);
    expect(d.getDate()).toBe(31);
    expect(d.getHours()).toBe(12);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('diffDays 使用本地自然日', () => {
    expect(diffDays('2026-12-01', '2026-12-02')).toBe(1);
    expect(diffDays('2026-12-02', '2026-12-01')).toBe(-1);
    expect(daysOverdue('2026-11-28', '2026-12-02')).toBe(4);
    expect(daysOverdue('2026-12-02', '2026-12-02')).toBe(0);
    expect(daysOverdue(undefined, '2026-12-02')).toBe(0);
  });

  it('校验非法日期', () => {
    expect(isValidDate('2026-02-28')).toBe(true);
    expect(isValidDate('2026-02-30')).toBe(false);
    expect(isValidDate('2026-13-01')).toBe(false);
    expect(isValidDate('')).toBe(false);
  });

  it('todayISO 与 formatDate 输出 YYYY-MM-DD', () => {
    expect(todayISO(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
    expect(formatDate(new Date(2026, 10, 9))).toBe('2026-11-09');
  });
});
