import type { Priority, Task, TaskFilters, TaskSort } from './types';
import { addDays, compareNullableDate } from './date';

export const PRIORITIES: Priority[] = ['high', 'medium', 'low'];
const PRIORITY_ORDER: Record<Priority, number> = { high: 0, medium: 1, low: 2 };

export interface TaskQuery {
  q: string;
  filters: TaskFilters;
  sort: TaskSort;
}

export const DEFAULT_FILTERS: TaskFilters = { status: 'todo' };

export function parseTaskQuery(params: URLSearchParams): TaskQuery {
  const statusRaw = params.get('status');
  const status = statusRaw === 'done' || statusRaw === 'all' || statusRaw === 'todo' ? statusRaw : 'todo';
  const priorities = (params.get('priority') ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p): p is Priority => PRIORITIES.includes(p as Priority));
  const tags = (params.get('tag') ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const dueRaw = params.get('due');
  const due = dueRaw === 'today' || dueRaw === 'overdue' || dueRaw === 'next7' || dueRaw === 'custom' ? dueRaw : undefined;
  const sortRaw = params.get('sort');
  const sort: TaskSort =
    sortRaw === 'priority-desc' || sortRaw === 'created-desc' || sortRaw === 'due-asc' ? sortRaw : 'due-asc';
  const filters: TaskFilters = { status };
  const listId = params.get('list');
  const projectId = params.get('project');
  const assigneeId = params.get('assignee');
  const from = params.get('from') ?? undefined;
  const to = params.get('to') ?? undefined;
  if (listId) filters.listId = listId;
  if (projectId) filters.projectId = projectId;
  if (assigneeId) filters.assigneeId = assigneeId;
  if (priorities.length) filters.priorities = priorities;
  if (tags.length) filters.tags = tags;
  if (due) filters.due = due;
  if (from) filters.from = from;
  if (to) filters.to = to;
  return { q: params.get('q') ?? '', filters, sort };
}

export function serializeTaskQuery(query: TaskQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query.q) params.set('q', query.q);
  const f = query.filters;
  if (f.status && f.status !== 'todo') params.set('status', f.status);
  if (f.listId) params.set('list', f.listId);
  if (f.projectId) params.set('project', f.projectId);
  if (f.assigneeId) params.set('assignee', f.assigneeId);
  if (f.priorities?.length) params.set('priority', [...f.priorities].sort().join(','));
  if (f.tags?.length) params.set('tag', [...f.tags].sort().join(','));
  if (f.due) params.set('due', f.due);
  if (f.from) params.set('from', f.from);
  if (f.to) params.set('to', f.to);
  if (query.sort !== 'due-asc') params.set('sort', query.sort);
  return params;
}

export function matchesSearch(task: Task, q: string): boolean {
  if (!q.trim()) return true;
  const needle = q.trim().toLowerCase();
  return (
    task.title.toLowerCase().includes(needle) ||
    task.description.toLowerCase().includes(needle) ||
    task.tags.some((t) => t.toLowerCase().includes(needle))
  );
}

export function matchesFilters(task: Task, filters: TaskFilters, today: string): boolean {
  if (task.status === 'archived') return false;
  const status = filters.status ?? 'todo';
  if (status === 'todo' && task.status !== 'todo') return false;
  if (status === 'done' && task.status !== 'done') return false;
  if (filters.listId && task.listId !== filters.listId) return false;
  if (filters.projectId && task.projectId !== filters.projectId) return false;
  if (filters.assigneeId && task.assigneeId !== filters.assigneeId) return false;
  if (filters.priorities?.length && !filters.priorities.includes(task.priority)) return false;
  if (filters.tags?.length && !filters.tags.some((tag) => task.tags.includes(tag))) return false;
  if (filters.due) {
    if (!task.dueDate) return false;
    if (filters.due === 'today' && task.dueDate !== today) return false;
    if (filters.due === 'overdue' && task.dueDate >= today) return false;
    if (filters.due === 'next7' && (task.dueDate < today || task.dueDate > addDays(today, 7))) return false;
    if (filters.due === 'custom') {
      if (filters.from && task.dueDate < filters.from) return false;
      if (filters.to && task.dueDate > filters.to) return false;
    }
  }
  return true;
}

export function filterAndSortTasks(tasks: Task[], query: TaskQuery, today: string): Task[] {
  const filtered = tasks.filter((t) => matchesFilters(t, query.filters, today) && matchesSearch(t, query.q));
  return sortTasks(filtered, query.sort);
}

export function sortTasks(tasks: Task[], sort: TaskSort): Task[] {
  const copy = [...tasks];
  copy.sort((a, b) => {
    if (sort === 'priority-desc') {
      const pd = PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
      if (pd !== 0) return pd;
      return compareNullableDate(a.dueDate, b.dueDate);
    }
    if (sort === 'created-desc') return b.createdAt.localeCompare(a.createdAt);
    const dd = compareNullableDate(a.dueDate, b.dueDate);
    if (dd !== 0) return dd;
    return PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
  });
  return copy;
}

export function todayTasks(tasks: Task[], today: string): Task[] {
  return sortTasks(
    tasks.filter((t) => t.status === 'todo' && t.dueDate === today),
    'priority-desc',
  );
}

export function overdueTasks(tasks: Task[], today: string): Task[] {
  return sortTasks(
    tasks.filter((t) => t.status === 'todo' && !!t.dueDate && t.dueDate < today),
    'priority-desc',
  );
}

export function hasActiveFilters(query: TaskQuery): boolean {
  const f = query.filters;
  return !!(
    query.q ||
    f.listId ||
    f.projectId ||
    f.assigneeId ||
    f.priorities?.length ||
    f.tags?.length ||
    f.due ||
    (f.status && f.status !== 'todo') ||
    query.sort !== 'due-asc'
  );
}

export function activeFilterChips(query: TaskQuery): Array<{ key: string; label: string; clear: () => void }> {
  const chips: Array<{ key: string; label: string; clear: () => void }> = [];
  const f = query.filters;
  if (query.q) chips.push({ key: 'q', label: `搜索：${query.q}`, clear: () => undefined });
  if (f.projectId) chips.push({ key: 'project', label: `项目：${f.projectId}`, clear: () => undefined });
  if (f.listId) chips.push({ key: 'list', label: `清单：${f.listId}`, clear: () => undefined });
  if (f.assigneeId) chips.push({ key: 'assignee', label: `负责人：${f.assigneeId}`, clear: () => undefined });
  if (f.priorities?.length) chips.push({ key: 'priority', label: `优先级：${f.priorities.join('/')}`, clear: () => undefined });
  if (f.tags?.length) chips.push({ key: 'tag', label: `标签：${f.tags.join('/')}`, clear: () => undefined });
  if (f.due) chips.push({ key: 'due', label: `截止：${dueLabel(f.due)}`, clear: () => undefined });
  return chips;
}

export function dueLabel(due: NonNullable<TaskFilters['due']>): string {
  return due === 'today' ? '今天' : due === 'overdue' ? '逾期' : due === 'next7' ? '未来 7 天' : '自定义区间';
}
