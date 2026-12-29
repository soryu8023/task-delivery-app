import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useAppState } from '../../store/hooks';
import { asDatabase } from '../../services/projection';
import { canEditList } from '../../domain/permissions';
import {
  PRIORITIES,
  activeFilterChips,
  dueLabel,
  filterAndSortTasks,
  hasActiveFilters,
  parseTaskQuery,
  serializeTaskQuery,
  type TaskQuery,
} from '../../domain/filters';
import type { Priority, Task, TaskFilters, TaskSort } from '../../domain/types';
import { completionStats } from '../../domain/stats';
import { messageOf, isServiceError } from '../../domain/errors';
import * as api from '../../services/api';
import { TaskTable } from '../../components/task/TaskTable';
import { useTaskMutations } from '../../components/task/useTaskMutations';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import {
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  PageHeader,
  useToast,
} from '../../components/ui';

interface MoveError {
  message: string;
  details?: Array<{ taskTitle: string; reason: string }>;
}

export function TasksPage() {
  const { visible, today } = useAppState();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { push } = useToast();
  const { pendingId, complete, postpone } = useTaskMutations();
  const viewIntent = useSubmitIntent();
  const actionIntent = useSubmitIntent();
  const query = parseTaskQuery(params);
  const [search, setSearch] = useState(query.q);
  const queryRef = useRef(query);
  queryRef.current = query;
  const [filterOpen, setFilterOpen] = useState(false);
  const [draftFilters, setDraftFilters] = useState<TaskFilters>(query.filters);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [targetList, setTargetList] = useState('');
  const [moveError, setMoveError] = useState<MoveError | null>(null);
  const [movePending, setMovePending] = useState(false);
  const [viewOpen, setViewOpen] = useState(false);
  const [viewName, setViewName] = useState('');
  const [viewPending, setViewPending] = useState(false);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameName, setRenameName] = useState('');
  const [deleteViewId, setDeleteViewId] = useState<string | null>(null);
  const [confirmTask, setConfirmTask] = useState<{ type: 'archive' | 'delete'; task: Task } | null>(null);
  const [confirmPending, setConfirmPending] = useState(false);

  useEffect(() => {
    setSearch(query.q);
  }, [query.q]);

  useEffect(() => {
    if (search === queryRef.current.q) return;
    const timer = window.setTimeout(() => {
      setParams(serializeTaskQuery({ ...queryRef.current, q: search }), { replace: true });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [search, setParams]);

  useEffect(() => {
    // 移动端“搜索”入口：/tasks?focus=search
    if (params.get('focus') === 'search') {
      const input = document.getElementById('task-search');
      input?.focus();
    }
  }, [params]);

  const tasks = useMemo(() => visible?.tasks ?? [], [visible]);
  const filtered = useMemo(
    () => (visible ? filterAndSortTasks(tasks, query, today) : []),
    [visible, tasks, query, today],
  );
  const filteredIds = filtered.map((t) => t.id).join(',');

  useEffect(() => {
    setSelected((prev) => new Set([...prev].filter((id) => filteredIds.split(',').includes(id))));
  }, [filteredIds]);

  if (!visible) return null;
  const db = asDatabase(visible);
  const editableLists = visible.lists.filter((l) => !l.deleted && canEditList(db, visible.actor, l));
  const isFiltered = hasActiveFilters(query);
  const chips = activeFilterChips(query).map((chip) => {
    if (chip.key === 'project') return { ...chip, label: `项目：${visible.projects.find((p) => p.id === query.filters.projectId)?.name ?? '—'}` };
    if (chip.key === 'list') return { ...chip, label: `清单：${visible.lists.find((l) => l.id === query.filters.listId)?.name ?? '—'}` };
    if (chip.key === 'assignee') return { ...chip, label: `负责人：${visible.users.find((u) => u.id === query.filters.assigneeId)?.name ?? '—'}` };
    if (chip.key === 'due' && query.filters.due) return { ...chip, label: `截止：${dueLabel(query.filters.due)}` };
    return chip;
  });

  const setQuery = (next: TaskQuery) => {
    setParams(serializeTaskQuery(next), { replace: true });
  };

  const clearAll = () => {
    setSelected(new Set());
    setParams(new URLSearchParams(), { replace: true });
  };

  const removeChip = (key: string) => {
    const next: TaskQuery = { q: query.q, filters: { ...query.filters }, sort: query.sort };
    if (key === 'q') next.q = '';
    if (key === 'project') delete next.filters.projectId;
    if (key === 'list') delete next.filters.listId;
    if (key === 'assignee') delete next.filters.assigneeId;
    if (key === 'priority') delete next.filters.priorities;
    if (key === 'tag') delete next.filters.tags;
    if (key === 'due') {
      delete next.filters.due;
      delete next.filters.from;
      delete next.filters.to;
    }
    setQuery(next);
  };

  const openFilters = () => {
    setDraftFilters({ ...query.filters });
    setFilterOpen(true);
  };

  const applyFilters = () => {
    setQuery({ q: query.q, filters: { ...draftFilters, status: query.filters.status ?? 'todo' }, sort: query.sort });
    setFilterOpen(false);
  };

  const allTags = [...new Set(tasks.flatMap((t) => t.tags))].sort();

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const doMove = async () => {
    setMoveError(null);
    if (!targetList) {
      setMoveError({ message: '请选择目标清单' });
      return;
    }
    setMovePending(true);
    try {
      const result = await api.moveTasks(
        [...selected],
        targetList,
        actionIntent.keyFor({ action: 'move', targetList, taskIds: [...selected].sort() }),
      );
      actionIntent.reset();
      push(`已移动 ${result.moved} 个任务`, 'success');
      setSelected(new Set());
      setTargetList('');
    } catch (error) {
      if (isServiceError(error)) {
        const details = Array.isArray(error.details)
          ? (error.details as Array<{ taskTitle: string; reason: string }>)
          : undefined;
        setMoveError({ message: error.message, details: details?.slice(0, 5) });
      } else {
        setMoveError({ message: messageOf(error) });
      }
    } finally {
      setMovePending(false);
    }
  };

  const openViewDialog = () => {
    setViewName('');
    setRenameId(null);
    setViewOpen(true);
  };

  const saveCurrentView = async () => {
    setViewPending(true);
    const payload = { viewName, filters: query.filters, sort: query.sort };
    try {
      await api.saveView(viewName, { ...query.filters }, query.sort, viewIntent.keyFor(payload));
      viewIntent.reset();
      push('视图已保存', 'success');
      setViewName('');
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setViewPending(false);
    }
  };

  const applyView = (view: (typeof visible.savedViews)[number]) => {
    setQuery({ q: '', filters: view.filters, sort: view.sort });
    setViewOpen(false);
  };

  const saveRename = async () => {
    if (!renameId) return;
    setViewPending(true);
    try {
      await api.renameView(renameId, renameName, viewIntent.keyFor({ action: 'rename', viewId: renameId, name: renameName }));
      viewIntent.reset();
      push('视图已重命名', 'success');
      setRenameId(null);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setViewPending(false);
    }
  };

  const deleteViewConfirm = async () => {
    if (!deleteViewId) return;
    setViewPending(true);
    try {
      await api.deleteView(deleteViewId, viewIntent.keyFor({ action: 'delete', viewId: deleteViewId }));
      viewIntent.reset();
      push('视图已删除', 'success');
      setDeleteViewId(null);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setViewPending(false);
    }
  };

  const runConfirm = async () => {
    if (!confirmTask) return;
    setConfirmPending(true);
    try {
      const key = actionIntent.keyFor({ action: confirmTask.type, taskId: confirmTask.task.id });
      if (confirmTask.type === 'archive') {
        await api.archiveTask(confirmTask.task.id, key);
        push('任务已归档', 'success');
      } else {
        await api.deleteTask(confirmTask.task.id, key);
        push('任务已删除', 'success');
      }
      actionIntent.reset();
      setConfirmTask(null);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setConfirmPending(false);
    }
  };

  const stats = completionStats(tasks, today);
  const statsTotal = stats.reduce((sum, d) => sum + d.count, 0);
  const maxStat = Math.max(1, ...stats.map((d) => d.count));
  const appliedView = visible.savedViews.find(
    (v) => !query.q && JSON.stringify(v.filters) === JSON.stringify(query.filters) && v.sort === query.sort,
  );

  const toListIds = [...selected].map((id) => tasks.find((t) => t.id === id)?.listId).filter(Boolean);
  const sameList = !!targetList && toListIds.length > 0 && toListIds.every((id) => id === targetList);

  const openNew = () => navigate('/tasks/new', { state: { background: location } });
  const selectAll = () => setSelected(new Set(filtered.map((t) => t.id)));

  return (
    <div className="tasks-page">
      <PageHeader
        title="全部任务"
        description="当前身份可见的全部进行中任务；归档任务只在归档页展示。"
        meta={<span>{filtered.length} 项结果 · 本地今天 {today}</span>}
        actions={<Button variant="primary" onClick={openNew}>新建任务</Button>}
      />

      <section className="panel stats-panel" aria-labelledby="stats-title">
        <div className="stats-head">
          <div>
            <h2 id="stats-title">近七天完成</h2>
            <p className="muted small">按 completedAt 统计；窗口内完成但已归档的任务仍计入，删除的任务不计入。共 {statsTotal} 项。</p>
          </div>
          <Badge tone="primary">共 {statsTotal} 项</Badge>
        </div>
        <div className="chart-bars" aria-hidden="true">
          {stats.map((d) => (
            <div className="chart-bar-wrap" key={d.date}>
              <span className="chart-value">{d.count}</span>
              <div className="chart-bar" style={{ height: `${Math.max(2, (d.count / maxStat) * 84)}px` }} />
              <span className="chart-label">{d.date.slice(5)}</span>
            </div>
          ))}
        </div>
        <details className="sr-table">
          <summary>查看近七天统计表格</summary>
          <table className="data-table">
            <caption>近七天每日完成数量</caption>
            <thead><tr><th scope="col">日期</th><th scope="col">完成数量</th></tr></thead>
            <tbody>
              {stats.map((d) => <tr key={d.date}><td>{d.date}</td><td>{d.count}</td></tr>)}
            </tbody>
          </table>
        </details>
      </section>

      <div className="toolbar" role="group" aria-label="任务筛选与排序">
        <div className="search-field">
          <label className="sr-only" htmlFor="task-search">搜索任务</label>
          <input
            id="task-search"
            type="search"
            placeholder="搜索标题、描述、标签"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="segmented" role="group" aria-label="任务状态">
          {(['todo', 'done', 'all'] as const).map((status) => (
            <button
              key={status}
              type="button"
              className={query.filters.status === status ? 'is-active' : ''}
              aria-pressed={query.filters.status === status}
              onClick={() => setQuery({ ...query, filters: { ...query.filters, status } })}
            >
              {status === 'todo' ? '进行中' : status === 'done' ? '已完成' : '全部'}
            </button>
          ))}
        </div>
        <Button onClick={openFilters}>
          筛选{countFilterDimensions(query.filters) > 0 ? `（${countFilterDimensions(query.filters)}）` : ''}
        </Button>
        <label className="sort-label">
          排序
          <select value={query.sort} onChange={(e) => setQuery({ ...query, sort: e.target.value as TaskSort })}>
            <option value="due-asc">截止日期升序</option>
            <option value="priority-desc">优先级降序</option>
            <option value="created-desc">创建时间降序</option>
          </select>
        </label>
        <Button onClick={openViewDialog}>保存视图{appliedView ? `：${appliedView.name}` : ''}</Button>
        {isFiltered ? <Button variant="ghost" onClick={clearAll}>清除全部</Button> : null}
      </div>

      {chips.length ? (
        <div className="inline-list filter-chips" aria-label="已应用的筛选条件">
          {chips.map((chip) => (
            <span className="chip" key={chip.key}>
              {chip.label}
              <button type="button" onClick={() => removeChip(chip.key)} aria-label={`移除筛选 ${chip.label}`}>×</button>
            </span>
          ))}
        </div>
      ) : null}

      {filtered.length > 0 ? (
        <div className="list-tools">
          <button type="button" className="text-btn" onClick={selected.size === filtered.length ? () => setSelected(new Set()) : selectAll}>
            {selected.size === filtered.length ? '取消全选' : '全选当前结果'}
          </button>
          <span className="muted small">共 {filtered.length} 项</span>
        </div>
      ) : null}

      {selected.size > 0 ? (
        <div className="bulk-bar" role="region" aria-label="批量操作">
          <strong>已选 {selected.size} 项</strong>
          <label>
            <span className="sr-only">移动到清单</span>
            <select value={targetList} onChange={(e) => setTargetList(e.target.value)}>
              <option value="">选择目标清单</option>
              {editableLists.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
            </select>
          </label>
          <Button pending={movePending} disabled={sameList} onClick={() => void doMove()}>移动到清单</Button>
          <Button variant="ghost" onClick={() => { setSelected(new Set()); setMoveError(null); }}>清除选择</Button>
          {sameList ? <span className="small">目标与当前清单相同，无需移动</span> : null}
          {moveError ? (
            <div className="bulk-error" role="alert">
              <strong>{moveError.message}</strong>
              {moveError.details?.length ? (
                <ul>
                  {moveError.details.map((d, i) => <li key={i}>{d.taskTitle ? `「${d.taskTitle}」：` : ''}{d.reason}</li>)}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <TaskTable
        visible={visible}
        today={today}
        tasks={filtered}
        selectedIds={selected}
        onToggle={toggleSelect}
        pendingId={pendingId}
        onComplete={complete}
        onPostpone={postpone}
        caption="全部任务列表"
        renderExtraActions={(task) => (
          <>
            <Button size="sm" variant="ghost" onClick={() => setConfirmTask({ type: 'archive', task })}>归档</Button>
            <Button size="sm" variant="ghost" className="text-danger" onClick={() => setConfirmTask({ type: 'delete', task })}>删除</Button>
          </>
        )}
        empty={
          <EmptyState
            title={isFiltered ? '没有符合条件的任务' : '还没有任务'}
            description={isFiltered ? '调整筛选或清除全部条件后再试。' : '新建第一个任务，或用 CSV 导入现有清单。'}
            action={
              isFiltered ? <Button onClick={clearAll}>清除全部条件</Button> :
                <div className="inline-list"><Button onClick={openNew}>新建任务</Button><Link className="btn btn-secondary" to="/import">CSV 导入</Link></div>
            }
          />
        }
      />

      <Dialog
        open={filterOpen}
        onClose={() => setFilterOpen(false)}
        title="组合筛选"
        description="不同类别之间为 AND，同一类别多选之间为 OR。"
        footer={<><Button onClick={() => setDraftFilters({ status: query.filters.status ?? 'todo' })}>重置</Button><Button variant="primary" onClick={applyFilters}>应用筛选</Button></>}
      >
        <div className="filter-grid">
          <Field label="清单" htmlFor="filter-list">
            <select id="filter-list" value={draftFilters.listId ?? ''} onChange={(e) => setDraftFilters({ ...draftFilters, listId: e.target.value || undefined })}>
              <option value="">全部清单</option>
              {visible.lists.filter((l) => !l.deleted).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </Field>
          <Field label="项目" htmlFor="filter-project">
            <select id="filter-project" value={draftFilters.projectId ?? ''} onChange={(e) => setDraftFilters({ ...draftFilters, projectId: e.target.value || undefined })}>
              <option value="">全部项目</option>
              {visible.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>
          <Field label="负责人" htmlFor="filter-assignee">
            <select id="filter-assignee" value={draftFilters.assigneeId ?? ''} onChange={(e) => setDraftFilters({ ...draftFilters, assigneeId: e.target.value || undefined })}>
              <option value="">全部负责人</option>
              {visible.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </Field>
          <Field label="截止范围" htmlFor="filter-due">
            <select id="filter-due" value={draftFilters.due ?? ''} onChange={(e) => setDraftFilters({ ...draftFilters, due: (e.target.value || undefined) as TaskFilters['due'] })}>
              <option value="">不限</option>
              <option value="today">今天</option>
              <option value="overdue">逾期</option>
              <option value="next7">未来 7 天</option>
              <option value="custom">自定义区间</option>
            </select>
          </Field>
          {draftFilters.due === 'custom' ? (
            <div className="field-row">
              <Field label="从" htmlFor="filter-from"><input id="filter-from" type="date" value={draftFilters.from ?? ''} onChange={(e) => setDraftFilters({ ...draftFilters, from: e.target.value || undefined })} /></Field>
              <Field label="到" htmlFor="filter-to"><input id="filter-to" type="date" value={draftFilters.to ?? ''} onChange={(e) => setDraftFilters({ ...draftFilters, to: e.target.value || undefined })} /></Field>
            </div>
          ) : null}
          <fieldset className="field">
            <legend>优先级</legend>
            <div className="inline-list">
              {PRIORITIES.map((p) => (
                <label key={p} className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={draftFilters.priorities?.includes(p) ?? false}
                    onChange={(e) => {
                      const current = draftFilters.priorities ?? [];
                      const next = e.target.checked ? [...current, p] : current.filter((x) => x !== p);
                      setDraftFilters({ ...draftFilters, priorities: next.length ? (next as Priority[]) : undefined });
                    }}
                  />
                  {p === 'high' ? '高' : p === 'medium' ? '中' : '低'}
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset className="field">
            <legend>标签</legend>
            <div className="tag-picker">
              {allTags.map((tag) => (
                <label key={tag} className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={draftFilters.tags?.includes(tag) ?? false}
                    onChange={(e) => {
                      const current = draftFilters.tags ?? [];
                      const next = e.target.checked ? [...current, tag] : current.filter((x) => x !== tag);
                      setDraftFilters({ ...draftFilters, tags: next.length ? next : undefined });
                    }}
                  />
                  {tag}
                </label>
              ))}
              {allTags.length === 0 ? <span className="muted small">暂无标签</span> : null}
            </div>
          </fieldset>
        </div>
      </Dialog>

      <Dialog
        open={viewOpen}
        onClose={() => setViewOpen(false)}
        title="保存的视图"
        description="视图保存筛选与排序，不包含搜索词。"
        width="lg"
        footer={<Button onClick={() => setViewOpen(false)}>关闭</Button>}
      >
        <div className="view-save">
          <Field label="为新视图命名" htmlFor="view-name" help="1–30 个字符，同一用户不可重名。">
            <input id="view-name" value={viewName} onChange={(e) => setViewName(e.target.value)} maxLength={30} />
          </Field>
          <Button variant="primary" pending={viewPending} onClick={() => void saveCurrentView()} disabled={!viewName.trim()}>保存当前筛选</Button>
        </div>
        <div className="divider" />
        {visible.savedViews.length === 0 ? <p className="muted">还没有保存的视图。</p> : (
          <ul className="view-list">
            {visible.savedViews.map((view) => (
              <li key={view.id} className="view-item">
                {renameId === view.id ? (
                  <div className="inline-list">
                    <label className="sr-only" htmlFor={`rename-${view.id}`}>新视图名称</label>
                    <input id={`rename-${view.id}`} value={renameName} onChange={(e) => setRenameName(e.target.value)} maxLength={30} />
                    <Button size="sm" pending={viewPending} onClick={() => void saveRename()}>保存</Button>
                    <Button size="sm" variant="ghost" onClick={() => setRenameId(null)}>取消</Button>
                  </div>
                ) : (
                  <>
                    <div>
                      <strong>{view.name}</strong>
                      <div className="muted small">{describeView(view.filters, view.sort, visible)}</div>
                    </div>
                    <div className="inline-list">
                      <Button size="sm" onClick={() => applyView(view)}>应用</Button>
                      <Button size="sm" variant="ghost" onClick={() => { setRenameId(view.id); setRenameName(view.name); }}>重命名</Button>
                      <Button size="sm" variant="ghost" className="text-danger" onClick={() => setDeleteViewId(view.id)}>删除</Button>
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </Dialog>

      <ConfirmDialog
        open={!!confirmTask}
        title={confirmTask?.type === 'delete' ? '删除任务？' : '归档任务？'}
        description={
          confirmTask?.type === 'delete'
            ? `将永久删除「${confirmTask.task.title}」并解除其依赖与里程碑关联。关联交付批次的任务不能删除。`
            : `归档「${confirmTask?.task.title ?? ''}」后会从全部任务、今天、逾期与工时中移除，可在归档页恢复。`
        }
        confirmLabel={confirmTask?.type === 'delete' ? '永久删除' : '归档'}
        danger={confirmTask?.type === 'delete'}
        pending={confirmPending}
        onCancel={() => setConfirmTask(null)}
        onConfirm={() => void runConfirm()}
      />

      <ConfirmDialog
        open={!!deleteViewId}
        title="删除保存的视图？"
        description="仅删除视图，不会删除任务。"
        confirmLabel="删除视图"
        danger
        pending={viewPending}
        onCancel={() => setDeleteViewId(null)}
        onConfirm={() => void deleteViewConfirm()}
      />
    </div>
  );
}

function countFilterDimensions(filters: TaskFilters): number {
  let count = 0;
  if (filters.listId) count += 1;
  if (filters.projectId) count += 1;
  if (filters.assigneeId) count += 1;
  if (filters.priorities?.length) count += 1;
  if (filters.tags?.length) count += 1;
  if (filters.due) count += 1;
  return count;
}

function describeView(filters: TaskFilters, sort: TaskSort, visible: NonNullable<ReturnType<typeof useAppState>['visible']>): string {
  const parts: string[] = [];
  if (filters.status && filters.status !== 'todo') parts.push(filters.status === 'done' ? '已完成' : '全部');
  if (filters.projectId) parts.push(visible.projects.find((p) => p.id === filters.projectId)?.name ?? '项目');
  if (filters.listId) parts.push(visible.lists.find((l) => l.id === filters.listId)?.name ?? '清单');
  if (filters.assigneeId) parts.push(visible.users.find((u) => u.id === filters.assigneeId)?.name ?? '负责人');
  if (filters.priorities?.length) parts.push(filters.priorities.join('/'));
  if (filters.tags?.length) parts.push(`#${filters.tags.join(' #')}`);
  if (filters.due) parts.push(dueLabel(filters.due));
  parts.push(sort === 'due-asc' ? '截止升序' : sort === 'priority-desc' ? '优先级降序' : '创建降序');
  return parts.join(' · ');
}
