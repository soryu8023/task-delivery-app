import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { Task, VisibleData } from '../../domain/types';
import { daysOverdue } from '../../domain/date';
import { workloadFor } from '../../domain/workload';
import { asDatabase } from '../../services/projection';
import { canEditTask } from '../../domain/permissions';
import { Badge, Button, PriorityBadge } from '../ui';

export function taskBatchNames(visible: VisibleData, taskId: string): string[] {
  return visible.batches.filter((b) => b.taskIds.includes(taskId)).map((b) => b.name);
}

export function directImpact(visible: VisibleData, taskId: string): { hidden: boolean; delayed: boolean; days: number; source?: string } | null {
  const deps = visible.dependencies.filter((d) => d.successorId === taskId);
  if (deps.length === 0) return null;
  const delayed = deps.filter((d) => d.delayed);
  if (delayed.length === 0) return null;
  const max = delayed.reduce((acc, d) => (d.delayDays > acc.delayDays ? d : acc), delayed[0]);
  const source = max.predecessorId ? visible.tasks.find((t) => t.id === max.predecessorId)?.title : undefined;
  return { hidden: !!max.hidden, delayed: true, days: max.delayDays, source };
}

export interface TaskTableProps {
  visible: VisibleData;
  today: string;
  tasks: Task[];
  selectedIds?: Set<string>;
  onToggle?: (taskId: string) => void;
  showList?: boolean;
  showProject?: boolean;
  /** 项目任务表按设计 9.5 展示承诺日期与依赖数。 */
  showPlanning?: boolean;
  pendingId?: string | null;
  onComplete?: (task: Task) => void;
  onPostpone?: (task: Task) => void;
  renderExtraActions?: (task: Task) => ReactNode;
  empty?: React.ReactNode;
  caption?: string;
}

export function TaskTable({
  visible,
  today,
  tasks,
  selectedIds,
  onToggle,
  showList = true,
  showProject = false,
  showPlanning = false,
  pendingId,
  onComplete,
  onPostpone,
  renderExtraActions,
  empty,
  caption,
}: TaskTableProps) {
  const location = useLocation();
  if (tasks.length === 0) return <>{empty ?? null}</>;

  const editorState = { background: location };
  const db = asDatabase(visible);
  const workloadProjectIds = new Set(visible.projects.map((p) => p.id));
  const listName = (id: string) => visible.lists.find((l) => l.id === id)?.name ?? '—';
  const canEditTaskRow = (task: Task) => task.status !== 'archived' && canEditTask(db, visible.actor, task);
  const taskListName = (task: Task) => {
    if (task.listDeleted) return `原清单（已删除）：${task.listName ?? listName(task.listId)}`;
    return listName(task.listId);
  };
  const projectName = (id?: string) => (id ? visible.projects.find((p) => p.id === id)?.name ?? '—' : '—');
  const userName = (id?: string) => (id ? visible.users.find((u) => u.id === id)?.name ?? '未知' : '未分配');
  const impacted = (task: Task) => directImpact(visible, task.id);
  const batchCount = (task: Task) => taskBatchNames(visible, task.id).length;
  const dependencyCount = (task: Task) => visible.dependencies.filter((d) => d.successorId === task.id).length;
  // FR-PROJ-07：任务列表只对“该负责人当天已超额”的任务显示徽标，点击进入工时明细。
  const workloadBadge = (task: Task) => {
    if (task.status !== 'todo' || !task.assigneeId || !task.dueDate || task.estimateHours == null) return null;
    const workload = workloadFor(db, task.assigneeId, task.dueDate, task.projectId, workloadProjectIds);
    if (!workload || (!workload.personalOver && !workload.projectOver)) return null;
    const label = workload.projectOver && workload.personalOver
      ? '工时超额'
      : workload.projectOver
        ? '单项目超额'
        : '个人总超额';
    const detail = [
      workload.projectOver ? `单项目 ${workload.projectHours.toFixed(1)}h / ${workload.projectCapacity.toFixed(1)}h` : '',
      workload.personalOver ? `个人总计 ${workload.personalHours.toFixed(1)}h / ${workload.personalCapacity.toFixed(1)}h` : '',
    ].filter(Boolean).join('；');
    return (
      <Link
        className="badge badge-danger workload-badge"
        to={task.projectId ? `/projects/${task.projectId}?tab=workload` : `/tasks/${task.id}`}
        state={task.projectId ? undefined : editorState}
        title={`${label}：${detail}`}
        aria-label={`${label}，点击查看工时明细`}
      >
        {label}
      </Link>
    );
  };

  return (
    <>
      <div className="desktop-table table-wrap">
        <table className="data-table">
          <caption>{caption ?? `任务列表，共 ${tasks.length} 项`}</caption>
          <thead>
            <tr>
              {selectedIds ? <th scope="col"><span className="sr-only">选择</span></th> : null}
              <th scope="col">任务</th>
              {showList ? <th scope="col">清单</th> : null}
              {showProject ? <th scope="col">项目</th> : null}
              <th scope="col">负责人</th>
              <th scope="col">截止</th>
              {showPlanning ? <th scope="col">承诺日期</th> : null}
              {showPlanning ? <th scope="col">依赖数</th> : null}
              <th scope="col">优先级</th>
              <th scope="col">估算</th>
              <th scope="col" className="cell-actions">操作</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((task) => {
              const impact = impacted(task);
              return (
                <tr key={task.id}>
                  {selectedIds ? (
                    <td>
                      <label className="checkbox-touch">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(task.id)}
                          onChange={() => onToggle?.(task.id)}
                          aria-label={`选择任务 ${task.title}`}
                        />
                      </label>
                    </td>
                  ) : null}
                  <td className="cell-task">
                    {/* 优先级已有独立列；任务单元格只保留标题、批次/重复/超额等状态和标签，避免多行撑高。 */}
                    <div className="task-cell-line">
                      <Link className="table-title" to={`/tasks/${task.id}`} state={editorState}>{task.title}</Link>
                      <div className="inline-list">
                        {batchCount(task) > 0 ? <Badge tone="primary">交付批次 {batchCount(task)}</Badge> : null}
                        {task.recurrence !== 'none' ? <Badge tone="neutral">{task.recurrence === 'daily' ? '每日重复' : '每周重复'}</Badge> : null}
                        {task.status === 'done' ? <Badge tone="success">已完成</Badge> : null}
                        {workloadBadge(task)}
                        {impact ? (
                          <Badge
                            tone="warning"
                            title={impact.hidden ? '其他项目依赖，点击任务查看详情' : `受「${impact.source ?? '前置任务'}」影响，延期 ${impact.days} 天`}
                          >
                            {impact.hidden ? '其他项目依赖' : `前置延期 ${impact.days} 天`}
                          </Badge>
                        ) : null}
                        {task.tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}
                      </div>
                    </div>
                  </td>
                  {showList ? <td className="nowrap">{taskListName(task)}</td> : null}
                  {showProject ? <td className="nowrap">{projectName(task.projectId)}</td> : null}
                  <td className="nowrap">{userName(task.assigneeId)}</td>
                  <td className={`nowrap ${task.status === 'todo' && task.dueDate && task.dueDate < today ? 'text-danger' : ''}`}>
                    {task.dueDate ?? '—'}
                    {task.status === 'todo' && task.dueDate && task.dueDate < today ? (
                      <div className="small">逾期 {daysOverdue(task.dueDate, today)} 天</div>
                    ) : null}
                  </td>
                  {showPlanning ? (
                    <td className="nowrap">
                      {task.commitmentDate ?? '—'}
                      {task.commitmentDate && task.dueDate && task.commitmentDate > task.dueDate ? (
                        <div className="small text-danger">晚于截止</div>
                      ) : null}
                    </td>
                  ) : null}
                  {showPlanning ? <td>{dependencyCount(task)}</td> : null}
                  <td><PriorityBadge priority={task.priority} /></td>
                  <td>{task.estimateHours != null ? `${task.estimateHours}h` : '—'}</td>
                  <td className="cell-actions">
                    <div className="row-actions">
                      {task.status === 'todo' && onComplete ? (
                        <Button size="sm" variant="ghost" pending={pendingId === task.id} onClick={() => onComplete(task)}>完成</Button>
                      ) : null}
                      {task.status === 'todo' && task.dueDate && onPostpone ? (
                        <Button size="sm" variant="ghost" disabled={pendingId === task.id} onClick={() => onPostpone(task)}>明天再提醒</Button>
                      ) : null}
                      <Link className="btn btn-secondary btn-sm" to={`/tasks/${task.id}`} state={editorState}>
                        {canEditTaskRow(task) ? '编辑' : '查看'}
                      </Link>
                      {renderExtraActions?.(task)}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="task-cards">
        {tasks.map((task) => {
          const impact = impacted(task);
          return (
            <article className="task-card" key={task.id}>
              <div className="task-card-head">
                <div>
                  <div className="inline-list" style={{ marginBottom: 4 }}>
                    <PriorityBadge priority={task.priority} />
                    {batchCount(task) > 0 ? <Badge tone="primary">交付批次</Badge> : null}
                    {task.status === 'done' ? <Badge tone="success">已完成</Badge> : null}
                    {workloadBadge(task)}
                  </div>
                  <Link className="task-card-title" to={`/tasks/${task.id}`} state={editorState}>{task.title}</Link>
                </div>
                {selectedIds ? (
                  <label className="checkbox-touch">
                    <input
                      type="checkbox"
                      checked={selectedIds.has(task.id)}
                      onChange={() => onToggle?.(task.id)}
                      aria-label={`选择任务 ${task.title}`}
                    />
                  </label>
                ) : null}
              </div>
              <div className="task-card-meta">
                <span>{taskListName(task)}</span>
                <span>{userName(task.assigneeId)}</span>
                <span className={task.status === 'todo' && task.dueDate && task.dueDate < today ? 'text-danger' : ''}>
                  {task.dueDate ?? '无截止'}
                  {task.status === 'todo' && task.dueDate && task.dueDate < today ? ` · 逾期 ${daysOverdue(task.dueDate, today)} 天` : ''}
                </span>
                <span>{task.estimateHours != null ? `${task.estimateHours}h` : '未估算'}</span>
                {showPlanning ? (
                  <span className={task.commitmentDate && task.dueDate && task.commitmentDate > task.dueDate ? 'text-danger' : ''}>
                    承诺 {task.commitmentDate ?? '未设置'}
                    {task.commitmentDate && task.dueDate && task.commitmentDate > task.dueDate ? ' · 晚于截止' : ''}
                  </span>
                ) : null}
                {showPlanning ? <span>依赖 {dependencyCount(task)}</span> : null}
              </div>
              {impact ? (
                <div className="notice notice-warning">
                  {impact.hidden ? '其他项目依赖' : `受「${impact.source ?? '前置任务'}」影响`} · 延期 {impact.days} 天
                </div>
              ) : null}
              {task.tags.length ? (
                <div className="tag-row">{task.tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}</div>
              ) : null}
              <div className="task-card-actions">
                {task.status === 'todo' && onComplete ? (
                  <Button size="sm" pending={pendingId === task.id} onClick={() => onComplete(task)}>完成</Button>
                ) : null}
                {task.status === 'todo' && task.dueDate && onPostpone ? (
                  <Button size="sm" disabled={pendingId === task.id} onClick={() => onPostpone(task)}>明天再提醒</Button>
                ) : null}
                <Link className="btn btn-secondary btn-sm" to={`/tasks/${task.id}`} state={editorState}>
                  {canEditTaskRow(task) ? '编辑' : '查看'}
                </Link>
                {renderExtraActions?.(task)}
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}
