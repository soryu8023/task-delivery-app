import { createSeed } from '../services/seed';
import {
  filterAndSortTasks,
  matchesFilters,
  matchesSearch,
  parseTaskQuery,
  serializeTaskQuery,
  sortTasks,
  todayTasks,
} from './filters';
import type { Task } from './types';

const TODAY = '2026-12-02';
const db = createSeed(TODAY);
const query = (s: string) => parseTaskQuery(new URLSearchParams(s));

describe('搜索、筛选、排序与 URL', () => {
  it('搜索标题、描述、标签且大小写不敏感', () => {
    const tasks = db.tasks;
    expect(tasks.filter((t) => matchesSearch(t, '接口')).map((t) => t.id)).toContain('t-web-api');
    expect(tasks.filter((t) => matchesSearch(t, '阻塞页面集成')).map((t) => t.id)).toContain('t-web-api');
    expect(tasks.filter((t) => matchesSearch(t, '埋点')).map((t) => t.id)).toContain('t-app-track');
    expect(tasks.filter((t) => matchesSearch(t, '不存在的关键词')).length).toBe(0);
  });

  it('类别之间 AND，同类多选 OR', () => {
    const filters = { status: 'todo' as const, projectId: 'p-web', priorities: ['high', 'medium'] as const, tags: ['后端'] };
    const result = filterAndSortTasks(db.tasks, { q: '', filters: { ...filters, priorities: [...filters.priorities] }, sort: 'due-asc' }, TODAY);
    expect(result.map((t) => t.id)).toEqual(['t-web-api']);
    const orResult = filterAndSortTasks(db.tasks, { q: '', filters: { status: 'todo', projectId: 'p-web', priorities: ['high', 'medium'] }, sort: 'due-asc' }, TODAY);
    expect(orResult.every((t) => t.priority === 'high' || t.priority === 'medium')).toBe(true);
    expect(orResult.length).toBeGreaterThan(1);
  });

  it('截止范围今天/逾期/未来 7 天', () => {
    const today = filterAndSortTasks(db.tasks, { q: '', filters: { status: 'todo', due: 'today' }, sort: 'due-asc' }, TODAY);
    expect(today.every((t) => t.dueDate === TODAY)).toBe(true);
    const overdue = filterAndSortTasks(db.tasks, { q: '', filters: { status: 'todo', due: 'overdue' }, sort: 'due-asc' }, TODAY);
    expect(overdue.every((t) => !!t.dueDate && t.dueDate < TODAY)).toBe(true);
    const next7 = filterAndSortTasks(db.tasks, { q: '', filters: { status: 'todo', due: 'next7' }, sort: 'due-asc' }, TODAY);
    expect(next7.some((t) => t.id === 't-inbox-minutes')).toBe(true);
  });

  it('排序：截止空值最后、优先级降序', () => {
    const sorted = sortTasks(db.tasks.filter((t) => t.projectId === 'p-web' && t.status === 'todo'), 'due-asc');
    const firstNoDue = sorted.findIndex((t) => !t.dueDate);
    if (firstNoDue >= 0) expect(sorted.slice(firstNoDue).every((t) => !t.dueDate)).toBe(true);
    const priority = sortTasks(db.tasks.filter((t) => t.status === 'todo'), 'priority-desc');
    expect(priority[0].priority).toBe('high');
  });

  it('URL 解析与序列化往返一致', () => {
    const parsed = query('q=接口&status=done&project=p-web&priority=high%2Cmedium&tag=前端&due=custom&from=2026-12-01&to=2026-12-31&sort=priority-desc');
    expect(parsed.q).toBe('接口');
    expect(parsed.filters.projectId).toBe('p-web');
    expect(parsed.filters.priorities).toEqual(['high', 'medium']);
    expect(parsed.sort).toBe('priority-desc');
    const serialized = serializeTaskQuery(parsed).toString();
    expect(serialized).toContain('q=%E6%8E%A5%E5%8F%A3');
    expect(parseTaskQuery(new URLSearchParams(serialized))).toEqual(parsed);
  });

  it('非法 URL 值回落默认', () => {
    const parsed = query('status=bogus&priority=P9&sort=nope&due=x');
    expect(parsed.filters.status).toBe('todo');
    expect(parsed.filters.priorities).toBeUndefined();
    expect(parsed.sort).toBe('due-asc');
    expect(parsed.filters.due).toBeUndefined();
  });

  it('今天视图按优先级降序且只含 todo', () => {
    const result = todayTasks(db.tasks, TODAY);
    expect(result.every((t) => t.status === 'todo' && t.dueDate === TODAY)).toBe(true);
    const priorities = result.map((t) => t.priority);
    expect(priorities).toEqual(['high', 'high', 'high', 'medium', 'low', 'low']);
  });

  it('归档任务不出现在全部任务筛选', () => {
    const archived = db.tasks.find((t) => t.status === 'archived') as Task;
    for (const status of ['todo', 'done', 'all'] as const) {
      expect(matchesFilters(archived, { status }, TODAY)).toBe(false);
    }
  });
});
