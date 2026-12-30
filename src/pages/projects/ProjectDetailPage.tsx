import { useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAppState } from '../../store/hooks';
import { asDatabase } from '../../services/projection';
import { canManageProject } from '../../domain/permissions';
import { computeDependencyImpact, milestoneStatus, milestoneStatusLabel } from '../../domain/dependency';
import { workloadFor, formatHours } from '../../domain/workload';
import { batchApprovals } from '../../domain/approval';
import { currentReport } from '../../domain/risk';
import { fieldErrorsOf, formMessageOf, messageOf } from '../../domain/errors';
import { diffDays, formatDateTime, todayISO } from '../../domain/date';
import type { Milestone } from '../../domain/types';
import * as api from '../../services/api';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import { Badge, Button, ConfirmDialog, Dialog, EmptyState, Field, PageHeader, Section, useToast } from '../../components/ui';
import { TaskTable } from '../../components/task/TaskTable';
import { ForbiddenPage } from '../errors/ForbiddenPage';
import { NotFoundPage } from '../errors/NotFoundPage';

type Tab = 'overview' | 'tasks' | 'members' | 'plan' | 'workload';
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'tasks', label: '任务' },
  { id: 'members', label: '成员' },
  { id: 'plan', label: '里程碑与依赖' },
  { id: 'workload', label: '工时' },
];

export function ProjectDetailPage() {
  const { visible, today } = useAppState();
  const { projectId } = useParams();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { push } = useToast();
  const [memberOpen, setMemberOpen] = useState(false);
  const [memberId, setMemberId] = useState('');
  const [removeTarget, setRemoveTarget] = useState<string | null>(null);
  const [transferTarget, setTransferTarget] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editForm, setEditForm] = useState({ name: '', description: '', startDate: '', endDate: '', dailyHoursPerMember: 4 });
  const [milestoneOpen, setMilestoneOpen] = useState(false);
  const [editingMilestone, setEditingMilestone] = useState<Milestone | null>(null);
  const [milestoneForm, setMilestoneForm] = useState({ name: '', date: '', description: '', taskIds: [] as string[] });
  const submitIntent = useSubmitIntent();
  const [deleteMilestone, setDeleteMilestone] = useState<Milestone | null>(null);
  const [depOpen, setDepOpen] = useState(false);
  const [depPred, setDepPred] = useState('');
  const [depSucc, setDepSucc] = useState('');
  const [depRemove, setDepRemove] = useState<string | null>(null);
  const [taskMilestone, setTaskMilestone] = useState('');
  const [taskAssignee, setTaskAssignee] = useState('');
  const [taskStatus, setTaskStatus] = useState<'todo' | 'done' | 'all'>('todo');
  const [workloadDate, setWorkloadDate] = useState(today || todayISO());
  const [dialogError, setDialogError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const clearDialogError = () => {
    setDialogError('');
    setFieldErrors({});
  };
  const showDialogError = (error: unknown) => {
    setFieldErrors(fieldErrorsOf(error));
    setDialogError(formMessageOf(error));
  };

  const tab = (params.get('tab') as Tab) ?? 'overview';
  const project = visible?.projects.find((p) => p.id === projectId);

  const projectTasks = useMemo(
    () => (visible && project ? visible.tasks.filter((t) => t.projectId === project.id) : []),
    [visible, project],
  );
  const impact = useMemo(
    () => (visible ? computeDependencyImpact(asDatabase(visible), today) : new Map()),
    [visible, today],
  );

  if (!visible) return null;
  if (!project) {
    return projectId && api.entityExists('project', projectId) ? <ForbiddenPage /> : <NotFoundPage />;
  }

  const db = asDatabase(visible);
  const caps = visible.projectCaps[project.id];
  const canManage = canManageProject(visible.actor, project);
  const tasks = projectTasks.filter((t) => t.status !== 'archived');
  const done = tasks.filter((t) => t.status === 'done').length;
  const overdue = tasks.filter((t) => t.status === 'todo' && t.dueDate && t.dueDate < today).length;
  const totalEstimate = tasks.reduce((sum, t) => sum + (t.estimateHours ?? 0), 0);
  const projectLists = visible.lists.filter((l) => !l.deleted && l.projectId === project.id);
  const newTaskList = projectLists[0];
  const members = project.memberIds
    .map((id) => visible.users.find((u) => u.id === id))
    .filter((u): u is NonNullable<typeof u> => !!u);
  const milestones = visible.milestones.filter((m) => m.projectId === project.id).sort((a, b) => a.date.localeCompare(b.date));
  const nextMilestone = milestones.find((m) => m.date >= today) ?? milestones[0];
  const projectBatches = visible.batches.filter((b) => b.projectId === project.id);
  const riskItems: string[] = [];
  const affectedTasks = tasks.filter((t) => impact.has(t.id));
  const hiddenAffected = projectTasks.filter((t) => visible.dependencies.some((d) => d.successorId === t.id && d.hidden && d.delayed));
  if (affectedTasks.length || hiddenAffected.length) riskItems.push(`${affectedTasks.length + hiddenAffected.length} 个任务受前置延期影响`);
  if (projectBatches.some((b) => b.status === 'pending' && !batchApprovals(db, b).bothValid)) riskItems.push('有批次审批未完成');
  if (projectBatches.some((b) => !currentReport(db, b.id, today) && visible.reports.some((r) => r.batchId === b.id))) riskItems.push('有风险报告已过期');

  const workloadProjectIds = new Set(visible.projects.map((p) => p.id));
  const workloadMembers = caps.viewAllWorkload ? members : members.filter((m) => m.id === visible.actor.id);

  const setTab = (next: Tab) => {
    const p = new URLSearchParams(params);
    p.set('tab', next);
    setParams(p, { replace: true });
  };

  const openEdit = () => {
    setEditForm({ name: project.name, description: project.description, startDate: project.startDate ?? '', endDate: project.endDate ?? '', dailyHoursPerMember: project.dailyHoursPerMember });
    clearDialogError();
    setEditOpen(true);
  };

  const saveProject = async () => {
    setPending(true);
    clearDialogError();
    try {
      const payload = {
        name: editForm.name,
        description: editForm.description,
        startDate: editForm.startDate || undefined,
        endDate: editForm.endDate || undefined,
        dailyHoursPerMember: Number(editForm.dailyHoursPerMember),
      };
      await api.updateProject(
        project.id,
        payload,
        submitIntent.keyFor({ action: 'updateProject', projectId: project.id, payload }),
      );
      submitIntent.reset();
      push('项目已更新', 'success');
      setEditOpen(false);
    } catch (error) {
      showDialogError(error);
    } finally {
      setPending(false);
    }
  };

  const addMember = async () => {
    if (!memberId) return;
    setPending(true);
    clearDialogError();
    try {
      await api.addMember(project.id, memberId, submitIntent.keyFor({ projectId: project.id, action: 'member', memberId }));
      submitIntent.reset();
      push('成员已添加', 'success');
      setMemberOpen(false);
      setMemberId('');
    } catch (error) {
      showDialogError(error);
    } finally {
      setPending(false);
    }
  };

  const doRemoveMember = async () => {
    if (!removeTarget) return;
    setPending(true);
    try {
      await api.removeMember(
        project.id,
        removeTarget,
        submitIntent.keyFor({ action: 'removeMember', projectId: project.id, memberId: removeTarget }),
      );
      submitIntent.reset();
      push('成员已移除，其未完成任务转为未分配', 'success');
      setRemoveTarget(null);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setPending(false);
    }
  };

  const doTransfer = async () => {
    if (!transferTarget) return;
    setPending(true);
    try {
      await api.transferOwner(
        project.id,
        transferTarget,
        submitIntent.keyFor({ action: 'transferOwner', projectId: project.id, memberId: transferTarget }),
      );
      submitIntent.reset();
      push('负责人已转移', 'success');
      setTransferTarget(null);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setPending(false);
    }
  };

  const openMilestone = (milestone?: Milestone) => {
    clearDialogError();
    setEditingMilestone(milestone ?? null);
    setMilestoneForm(milestone
      ? { name: milestone.name, date: milestone.date, description: milestone.description ?? '', taskIds: [...milestone.taskIds] }
      : { name: '', date: '', description: '', taskIds: [] });
    setMilestoneOpen(true);
  };

  const saveMilestone = async () => {
    setPending(true);
    clearDialogError();
    try {
      if (editingMilestone) {
        await api.updateMilestone(
          editingMilestone.id,
          milestoneForm,
          submitIntent.keyFor({ action: 'updateMilestone', milestoneId: editingMilestone.id, ...milestoneForm }),
        );
      } else {
        await api.createMilestone(project.id, milestoneForm, submitIntent.keyFor({ projectId: project.id, action: 'milestone', ...milestoneForm }));
      }
      submitIntent.reset();
      push(editingMilestone ? '里程碑已更新' : '里程碑已创建', 'success');
      setMilestoneOpen(false);
    } catch (error) {
      showDialogError(error);
    } finally {
      setPending(false);
    }
  };

  const doDeleteMilestone = async () => {
    if (!deleteMilestone) return;
    setPending(true);
    try {
      await api.deleteMilestone(
        deleteMilestone.id,
        submitIntent.keyFor({ action: 'deleteMilestone', milestoneId: deleteMilestone.id }),
      );
      submitIntent.reset();
      push('里程碑已删除，任务关联已解除', 'success');
      setDeleteMilestone(null);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setPending(false);
    }
  };

  const addDependency = async () => {
    if (!depPred || !depSucc) return;
    setPending(true);
    clearDialogError();
    try {
      await api.addDependency(depPred, depSucc, submitIntent.keyFor({ action: 'dependency', depPred, depSucc }));
      submitIntent.reset();
      push('依赖已添加', 'success');
      setDepOpen(false);
      setDepPred('');
      setDepSucc('');
    } catch (error) {
      showDialogError(error);
    } finally {
      setPending(false);
    }
  };

  const removeDependency = async () => {
    if (!depRemove) return;
    setPending(true);
    try {
      await api.removeDependency(
        depRemove,
        submitIntent.keyFor({ action: 'removeDependency', dependencyId: depRemove }),
      );
      submitIntent.reset();
      push('依赖已解除', 'success');
      setDepRemove(null);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setPending(false);
    }
  };

  const filteredProjectTasks = tasks.filter((t) => {
    if (taskStatus !== 'all' && t.status !== taskStatus) return false;
    if (taskMilestone && t.milestoneId !== taskMilestone) return false;
    if (taskAssignee && t.assigneeId !== taskAssignee) return false;
    return true;
  });

  const groupedMilestones = milestones.reduce<Record<string, Milestone[]>>((acc, m) => {
    (acc[m.date] ??= []).push(m);
    return acc;
  }, {});

  const delayed = tasks.filter((t) => t.status === 'todo' && t.dueDate && t.dueDate < today);
  // 只有真正产生后继影响的任务才算“前置任务延期”，避免把无后继的逾期任务也计入。
  const delayedSources = delayed.filter((source) =>
    [...impact.values()].some((info) => info.sources.includes(source.id)),
  );
  const impactedMilestones = new Set(affectedTasks.map((t) => t.milestoneId).filter(Boolean));

  return (
    <div>
      <PageHeader
        title={project.name}
        description={project.description || '暂无描述'}
        meta={
          <div className="inline-list">
            <span>负责人 {visible.users.find((u) => u.id === project.ownerId)?.name ?? '—'}</span>
            <span>成员 {project.memberIds.length}</span>
            <span>单成员日上限 {project.dailyHoursPerMember}h</span>
            {project.startDate || project.endDate ? <span>{project.startDate ?? '—'} ~ {project.endDate ?? '—'}</span> : null}
          </div>
        }
        actions={
          <>
            {canManage ? <Button onClick={openEdit}>编辑项目</Button> : null}
            {newTaskList ? <Button variant="primary" onClick={() => navigate(`/tasks/new?list=${newTaskList.id}`, { state: { background: location } })}>新建项目任务</Button> : null}
          </>
        }
      />

      <nav className="tabs" aria-label="项目页面">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            aria-current={tab === t.id ? 'page' : undefined}
            className={tab === t.id ? 'is-active' : ''}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      {tab === 'overview' ? (
        <>
          <div className="stat-grid">
            <Stat label="任务总数" value={String(tasks.length)} />
            <Stat label="已完成" value={String(done)} />
            <Stat label="逾期" value={String(overdue)} tone={overdue ? 'danger' : undefined} />
            <Stat label="总估算" value={formatHours(totalEstimate)} />
          </div>
          <div className="two-col">
            <Section title="项目信息">
              <dl className="kv">
                <dt>计划日期</dt><dd>{project.startDate ?? '—'} ~ {project.endDate ?? '—'}</dd>
                <dt>单成员日上限</dt><dd>{project.dailyHoursPerMember}h</dd>
                <dt>项目清单</dt><dd>{projectLists.map((l) => l.name).join('、') || '—'}</dd>
                <dt>下一个里程碑</dt><dd>{nextMilestone ? `${nextMilestone.name} · ${nextMilestone.date}（${milestoneStatusLabel(milestoneStatus(db, nextMilestone, today))}）` : '—'}</dd>
              </dl>
            </Section>
            <Section title="风险摘要">
              {riskItems.length ? <ul className="risk-list">{riskItems.map((r) => <li key={r}><Badge tone="warning">{r}</Badge></li>)}</ul> : <p className="muted">当前未发现项目级风险。</p>}
              <div className="inline-list" style={{ marginTop: 10 }}>
                <Link className="btn btn-secondary btn-sm" to={`/projects/${project.id}?tab=plan`}>查看计划与影响</Link>
                <Link className="btn btn-secondary btn-sm" to={`/projects/${project.id}?tab=workload`}>查看工时</Link>
              </div>
            </Section>
          </div>
          <Section title="当天工时摘要" description="按截止日期等于所选日期的未完成任务估算汇总；成员只能看到自己。">
            {workloadMembers.length === 0 ? <p className="muted small">当前身份无权查看工时明细。</p> : (
              <div className="table-wrap">
                <table className="data-table">
                  <caption>项目成员当天工时（{today}）</caption>
                  <thead><tr><th scope="col">成员</th><th scope="col">项目工时</th><th scope="col">个人总工时</th></tr></thead>
                  <tbody>
                    {workloadMembers.map((m) => {
                      const w = workloadFor(db, m.id, today, project.id, workloadProjectIds);
                      if (!w) return null;
                      return (
                        <tr key={m.id}>
                          <td>{m.name}</td>
                          <td>{w.projectHours.toFixed(1)}h / {w.projectCapacity.toFixed(1)}h {w.projectOver ? <Badge tone="danger">单项目超额</Badge> : null}</td>
                          <td>{w.personalHours.toFixed(1)}h / {w.personalCapacity.toFixed(1)}h {w.personalOver ? <Badge tone="danger">个人总工时超额</Badge> : null}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
          <Section title="最近活动">
            <ul className="activity-list">
              {[...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 5).map((t) => (
                <li key={t.id}>
                  <span>{t.title}</span>
                  <span className="muted small">{formatDateTime(t.updatedAt)} · {t.status === 'done' ? '已完成' : '进行中'}</span>
                </li>
              ))}
            </ul>
          </Section>
        </>
      ) : null}

      {tab === 'tasks' ? (
        <>
          <div className="toolbar">
            <label className="sort-label">里程碑
              <select value={taskMilestone} onChange={(e) => setTaskMilestone(e.target.value)}>
                <option value="">全部</option>
                {milestones.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            </label>
            <label className="sort-label">负责人
              <select value={taskAssignee} onChange={(e) => setTaskAssignee(e.target.value)}>
                <option value="">全部</option>
                {members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            </label>
            <div className="segmented" role="group" aria-label="任务状态">
              {(['todo', 'done', 'all'] as const).map((s) => (
                <button key={s} type="button" className={taskStatus === s ? 'is-active' : ''} aria-pressed={taskStatus === s} onClick={() => setTaskStatus(s)}>
                  {s === 'todo' ? '进行中' : s === 'done' ? '已完成' : '全部'}
                </button>
              ))}
            </div>
          </div>
          <TaskTable visible={visible} today={today} tasks={filteredProjectTasks} showProject={false} showPlanning caption="项目任务" empty={<EmptyState title="没有符合条件的项目任务" description="可以新建项目任务，或调整筛选。" action={newTaskList ? <Button onClick={() => navigate(`/tasks/new?list=${newTaskList.id}`, { state: { background: location } })}>新建任务</Button> : undefined} />} />
        </>
      ) : null}

      {tab === 'members' ? (
        <Section
          title="成员"
          description="移除成员时其未完成任务转为未分配；负责人需先转移；有未处理审批的成员不能移除。"
          actions={caps.manageMembers ? <Button onClick={() => { setMemberId(''); clearDialogError(); setMemberOpen(true); }}>添加成员</Button> : null}
        >
          <div className="table-wrap">
            <table className="data-table">
              <caption>项目成员与当天工时</caption>
              <thead><tr><th scope="col">姓名</th><th scope="col">角色</th><th scope="col">进行中任务</th><th scope="col">当天估算</th><th scope="col">操作</th></tr></thead>
              <tbody>
                {members.map((m) => {
                  const canSeeWorkload = caps.viewAllWorkload || m.id === visible.actor.id;
                  const w = canSeeWorkload ? workloadFor(db, m.id, today, project.id, workloadProjectIds) : undefined;
                  return (
                    <tr key={m.id}>
                      <td>{m.name}</td>
                      <td>{m.id === project.ownerId ? <Badge tone="primary">负责人</Badge> : '成员'}</td>
                      <td>{tasks.filter((t) => t.assigneeId === m.id && t.status === 'todo').length}</td>
                      <td>{canSeeWorkload ? (w ? `${w.projectHours.toFixed(1)}h` : '—') : <span className="muted small">仅本人可见</span>}</td>
                      <td>
                        {caps.manageMembers ? (
                          <div className="row-actions">
                            {m.id !== project.ownerId ? <Button size="sm" variant="ghost" onClick={() => setTransferTarget(m.id)}>设为负责人</Button> : null}
                            {m.id !== project.ownerId ? <Button size="sm" variant="ghost" className="text-danger" onClick={() => setRemoveTarget(m.id)}>移除</Button> : null}
                          </div>
                        ) : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Section>
      ) : null}

      {tab === 'plan' ? (
        <>
          <div className={`impact-banner ${delayed.length ? 'is-risk' : ''}`} role="status">
            <strong>{delayedSources.length} 个可见前置任务延期</strong>
            <span>{delayed.length} 个逾期任务中，影响 {affectedTasks.length} 个任务、{impactedMilestones.size} 个里程碑{hiddenAffected.length ? `；另有 ${hiddenAffected.length} 个任务受其他项目依赖影响` : ''}。</span>
            <span className="muted small">只展示影响，不自动修改任何任务或里程碑日期。</span>
          </div>
          <Section
            title="里程碑"
            description="状态派生：全部关联任务完成 → 已完成；存在逾期任务 → 有风险；其余为计划中。"
            actions={canManage ? <Button onClick={() => openMilestone()}>新建里程碑</Button> : null}
          >
            {milestones.length === 0 ? <EmptyState title="还没有里程碑" description="创建里程碑并关联同项目任务。" action={canManage ? <Button onClick={() => openMilestone()}>新建里程碑</Button> : undefined} /> : (
              <div className="milestone-list">
                {Object.entries(groupedMilestones).map(([date, items]) => (
                  <div className="milestone-group" key={date}>
                    <h3>{date}</h3>
                    {items.map((m) => {
                      const status = milestoneStatus(db, m, today);
                      const affected = m.taskIds.some((id) => impactedMilestones.has(id));
                      return (
                        <article className="milestone-card" key={m.id}>
                          <div className="milestone-head">
                            <div>
                              <strong>{m.name}</strong>
                              {m.description ? <p className="muted small">{m.description}</p> : null}
                            </div>
                            <div className="inline-list">
                              <Badge tone={status === 'risk' || affected ? 'danger' : status === 'done' ? 'success' : 'neutral'}>{status === 'risk' || affected ? '有风险' : milestoneStatusLabel(status)}</Badge>
                              {canManage ? <><Button size="sm" variant="ghost" onClick={() => openMilestone(m)}>编辑</Button><Button size="sm" variant="ghost" className="text-danger" onClick={() => setDeleteMilestone(m)}>删除</Button></> : null}
                            </div>
                          </div>
                          <ul className="milestone-tasks">
                            {m.taskIds.length === 0 ? <li className="muted small">未关联任务</li> : m.taskIds.map((id) => {
                              const t = visible.tasks.find((x) => x.id === id);
                              if (!t) return null;
                              const inf = impact.get(id);
                              return (
                                <li key={id}>
                                  <Link to={`/tasks/${id}`} state={{ background: location }}>{t.title}</Link>
                                  <span className="muted small">{t.status === 'done' ? '已完成' : t.dueDate ?? '无截止'}{inf ? ` · 受前置影响延期 ${inf.delayDays} 天` : ''}</span>
                                </li>
                              );
                            })}
                          </ul>
                        </article>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </Section>
          <Section title="依赖链" description="可跨项目依赖；无权查看的前置任务只显示占位提示。删除依赖只解除关系，不删除任务。" actions={canManage ? <Button onClick={() => { setDepPred(''); setDepSucc(''); clearDialogError(); setDepOpen(true); }}>添加依赖</Button> : null}>
            {visible.dependencies.filter((d) => projectTasks.some((t) => t.id === d.successorId || t.id === d.predecessorId)).length === 0 ? <p className="muted">暂无依赖。</p> : (
              <ul className="dependency-list">
                {visible.dependencies.filter((d) => projectTasks.some((t) => t.id === d.successorId || t.id === d.predecessorId)).map((d) => {
                  const pred = d.predecessorId ? visible.tasks.find((t) => t.id === d.predecessorId) : undefined;
                  const succ = visible.tasks.find((t) => t.id === d.successorId);
                  return (
                    <li key={d.id}>
                      <span>
                        {d.hidden ? '其他项目依赖' : pred?.title ?? '未知任务'} → {succ?.title ?? '未知任务'}
                        {d.delayed ? <Badge tone="danger">已延期 {d.delayDays} 天</Badge> : <Badge tone="success">正常</Badge>}
                        {d.crossProject ? <Badge tone="warning">跨项目</Badge> : null}
                      </span>
                      {canManage ? <Button size="sm" variant="ghost" onClick={() => setDepRemove(d.id)}>解除</Button> : null}
                    </li>
                  );
                })}
              </ul>
            )}
            {delayed.length ? (
              <div className="notice notice-warning" style={{ marginTop: 12 }}>
                <strong>延期链路</strong>
                <ul>
                  {delayed.map((source) => {
                    const affected = [...impact.entries()].filter(([, info]) => info.sources.includes(source.id));
                    return (
                      <li key={source.id}>
                        {source.title}（{source.dueDate}，逾期 {Math.max(0, diffDays(source.dueDate as string, today))} 天）
                        {affected.length ? ` → 影响 ${affected.map(([id]) => visible.tasks.find((t) => t.id === id)?.title ?? id).join('、')}` : '（无后继任务）'}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
          </Section>
        </>
      ) : null}

      {tab === 'workload' ? (
        <Section title="工时矩阵" description="个人总工时与单项目工时分别判断、分别提示；只统计当前查看者有权访问的项目，成员只能查看自己。">
          <div className="toolbar">
            <label className="sort-label">日期
              <input type="date" value={workloadDate} onChange={(e) => setWorkloadDate(e.target.value)} />
            </label>
            <Badge tone="neutral">项目上限 {project.dailyHoursPerMember}h</Badge>
            <Badge tone="neutral">个人容量 {visible.actor.dailyCapacityHours}h</Badge>
          </div>
          {workloadMembers.length === 0 ? <p className="muted">当前身份无权查看该项目工时明细。</p> : (
            <div className="table-wrap">
              <table className="data-table">
                <caption>{workloadDate} 项目成员工时</caption>
                <thead><tr><th scope="col">成员</th><th scope="col">{project.name} 项目工时</th><th scope="col">个人当天总工时</th></tr></thead>
                <tbody>
                  {workloadMembers.map((m) => {
                    const w = workloadFor(db, m.id, workloadDate, project.id, workloadProjectIds);
                    if (!w) return null;
                    return (
                      <tr key={m.id}>
                        <td>{m.name}</td>
                        <td>
                          <div>已排 {w.projectHours.toFixed(1)}h / 容量 {w.projectCapacity.toFixed(1)}h</div>
                          {w.projectOver ? <Badge tone="danger">单项目工时超额 · 超 { (w.projectHours - w.projectCapacity).toFixed(1)}h</Badge> : <Badge tone="success">未超额</Badge>}
                        </td>
                        <td>
                          <div>已排 {w.personalHours.toFixed(1)}h / 容量 {w.personalCapacity.toFixed(1)}h</div>
                          {w.personalOver ? <Badge tone="danger">个人当天总工时超额 · 超 { (w.personalHours - w.personalCapacity).toFixed(1)}h</Badge> : <Badge tone="success">未超额</Badge>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <p className="muted small" style={{ marginTop: 8 }}>口径：截止日期等于所选日期、未完成且未归档、已填写估算的任务之和；无估算按 0 计。严格大于容量才算超额。</p>
        </Section>
      ) : null}

      <Dialog open={editOpen} onClose={() => setEditOpen(false)} title="编辑项目" footer={<><Button onClick={() => setEditOpen(false)}>取消</Button><Button variant="primary" pending={pending} onClick={() => void saveProject()}>保存</Button></>}>
        {dialogError ? <div className="error-panel" role="alert">{dialogError}</div> : null}
        <Field label="项目名称" htmlFor="edit-project-name" required error={fieldErrors.name}><input id="edit-project-name" value={editForm.name} maxLength={60} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} /></Field>
        <Field label="描述" htmlFor="edit-project-desc" error={fieldErrors.description}><textarea id="edit-project-desc" value={editForm.description} maxLength={1000} onChange={(e) => setEditForm({ ...editForm, description: e.target.value })} /></Field>
        <div className="field-row">
          <Field label="计划开始" htmlFor="edit-project-start" error={fieldErrors.startDate}><input id="edit-project-start" type="date" value={editForm.startDate} onChange={(e) => setEditForm({ ...editForm, startDate: e.target.value })} /></Field>
          <Field label="计划结束" htmlFor="edit-project-end" error={fieldErrors.endDate}><input id="edit-project-end" type="date" value={editForm.endDate} onChange={(e) => setEditForm({ ...editForm, endDate: e.target.value })} /></Field>
        </div>
        <Field label="单成员单日工时上限" htmlFor="edit-project-hours" error={fieldErrors.dailyHoursPerMember}><input id="edit-project-hours" type="number" min={0.5} max={24} step={0.5} value={editForm.dailyHoursPerMember} onChange={(e) => setEditForm({ ...editForm, dailyHoursPerMember: Number(e.target.value) })} /></Field>
      </Dialog>

      <Dialog open={memberOpen} onClose={() => setMemberOpen(false)} title="添加成员" footer={<><Button onClick={() => setMemberOpen(false)}>取消</Button><Button variant="primary" pending={pending} disabled={!memberId} onClick={() => void addMember()}>添加</Button></>}>
        {dialogError ? <div className="error-panel" role="alert">{dialogError}</div> : null}
        <Field label="选择账号" htmlFor="member-select" help="同一账号不可重复添加。" error={fieldErrors.userId}>
          <select id="member-select" value={memberId} onChange={(e) => setMemberId(e.target.value)}>
            <option value="">请选择</option>
            {visible.users.filter((u) => !project.memberIds.includes(u.id)).map((u) => <option key={u.id} value={u.id}>{u.name}（{u.roles.join(' / ')}）</option>)}
          </select>
        </Field>
      </Dialog>

      <ConfirmDialog open={!!removeTarget} title="移除项目成员？" description={`将「${visible.users.find((u) => u.id === removeTarget)?.name ?? ''}」移出项目；其未完成任务会转为未分配，任务不会删除。有未处理审批时会被拒绝。`} confirmLabel="移除成员" danger pending={pending} onCancel={() => setRemoveTarget(null)} onConfirm={() => void doRemoveMember()} />
      <ConfirmDialog open={!!transferTarget} title="转移项目负责人？" description={`将负责人转移给「${visible.users.find((u) => u.id === transferTarget)?.name ?? ''}」，原负责人保留为普通成员。`} confirmLabel="转移负责人" pending={pending} onCancel={() => setTransferTarget(null)} onConfirm={() => void doTransfer()} />
      <ConfirmDialog open={!!depRemove} title="解除依赖？" description="仅解除前置关系，不删除任何任务。" confirmLabel="解除依赖" pending={pending} onCancel={() => setDepRemove(null)} onConfirm={() => void removeDependency()} />
      <ConfirmDialog open={!!deleteMilestone} title="删除里程碑？" description={`删除「${deleteMilestone?.name ?? ''}」只解除任务关联，不删除任务。`} confirmLabel="删除里程碑" danger pending={pending} onCancel={() => setDeleteMilestone(null)} onConfirm={() => void doDeleteMilestone()} />

      <Dialog open={milestoneOpen} onClose={() => setMilestoneOpen(false)} title={editingMilestone ? '编辑里程碑' : '新建里程碑'} width="lg" footer={<><Button onClick={() => setMilestoneOpen(false)}>取消</Button><Button variant="primary" pending={pending} onClick={() => void saveMilestone()}>保存</Button></>}>
        {dialogError ? <div className="error-panel" role="alert">{dialogError}</div> : null}
        <Field label="名称" htmlFor="milestone-name" required error={fieldErrors.name}><input id="milestone-name" value={milestoneForm.name} maxLength={60} onChange={(e) => setMilestoneForm({ ...milestoneForm, name: e.target.value })} /></Field>
        <Field label="日期" htmlFor="milestone-date" required error={fieldErrors.date}><input id="milestone-date" type="date" value={milestoneForm.date} onChange={(e) => setMilestoneForm({ ...milestoneForm, date: e.target.value })} /></Field>
        <Field label="描述" htmlFor="milestone-desc"><textarea id="milestone-desc" value={milestoneForm.description} onChange={(e) => setMilestoneForm({ ...milestoneForm, description: e.target.value })} /></Field>
        <fieldset className="field">
          <legend>关联任务（同项目，一个任务最多一个里程碑）</legend>
          <div className="checkbox-list">
            {tasks.map((t) => (
              <label key={t.id} className="checkbox-row">
                <input
                  type="checkbox"
                  checked={milestoneForm.taskIds.includes(t.id)}
                  onChange={(e) => setMilestoneForm({ ...milestoneForm, taskIds: e.target.checked ? [...milestoneForm.taskIds, t.id] : milestoneForm.taskIds.filter((id) => id !== t.id) })}
                />
                {t.title}
              </label>
            ))}
          </div>
          {fieldErrors.taskIds ? <p className="field-error" role="alert">{fieldErrors.taskIds}</p> : null}
        </fieldset>
      </Dialog>

      <Dialog open={depOpen} onClose={() => setDepOpen(false)} title="添加依赖" footer={<><Button onClick={() => setDepOpen(false)}>取消</Button><Button variant="primary" pending={pending} disabled={!depPred || !depSucc} onClick={() => void addDependency()}>添加依赖</Button></>}>
        {dialogError ? <div className="error-panel" role="alert">{dialogError}</div> : null}
        <p className="muted small">不能自依赖、重复或形成环；跨项目依赖需要同时可见两个项目。</p>
        <Field label="前置任务" htmlFor="dep-pred" required>
          <select id="dep-pred" value={depPred} onChange={(e) => setDepPred(e.target.value)}>
            <option value="">请选择</option>
            {visible.tasks.filter((t) => t.status !== 'archived').map((t) => {
              const sourceProject = visible.projects.find((p) => p.id === t.projectId);
              return <option key={t.id} value={t.id}>{sourceProject ? `${sourceProject.name} / ` : '个人 / '}{t.title}</option>;
            })}
          </select>
        </Field>
        <Field label="后继任务" htmlFor="dep-succ" required>
          <select id="dep-succ" value={depSucc} onChange={(e) => setDepSucc(e.target.value)}>
            <option value="">请选择</option>
            {projectTasks.filter((t) => t.status !== 'archived').map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
          </select>
        </Field>
      </Dialog>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'danger' }) {
  return (
    <div className="stat-card">
      <span className="stat-label">{label}</span>
      <strong className={tone === 'danger' ? 'text-danger' : ''}>{value}</strong>
    </div>
  );
}
