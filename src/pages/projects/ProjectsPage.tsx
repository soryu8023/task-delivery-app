import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAppState } from '../../store/hooks';
import { asDatabase } from '../../services/projection';
import { canCreateProject } from '../../domain/permissions';
import { computeDependencyImpact, milestoneStatus } from '../../domain/dependency';
import { batchApprovals } from '../../domain/approval';
import { currentReport } from '../../domain/risk';
import { fieldErrorsOf, formMessageOf } from '../../domain/errors';
import type { Project } from '../../domain/types';
import * as api from '../../services/api';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import { Badge, Button, Dialog, EmptyState, Field, PageHeader, useToast } from '../../components/ui';

export function ProjectsPage() {
  const { visible, today } = useAppState();
  const navigate = useNavigate();
  const { push } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [form, setForm] = useState({ name: '', description: '', startDate: '', endDate: '', dailyHoursPerMember: 4 });
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const submitIntent = useSubmitIntent();

  if (!visible) return null;
  const db = asDatabase(visible);
  const impact = computeDependencyImpact(db, today);
  const canCreate = canCreateProject(visible.actor);

  const projectMeta = visible.projects.map((project) => {
      const tasks = visible.tasks.filter((t) => t.projectId === project.id && t.status !== 'archived');
      const done = tasks.filter((t) => t.status === 'done').length;
      const milestones = visible.milestones.filter((m) => m.projectId === project.id).sort((a, b) => a.date.localeCompare(b.date));
      const nextMilestone = milestones.find((m) => m.date >= today) ?? milestones[0];
      const affected = tasks.some((t) => impact.has(t.id)) || visible.dependencies.some((d) => d.hidden && d.delayed && tasks.some((t) => t.id === d.successorId));
      const batches = visible.batches.filter((b) => b.projectId === project.id);
      const approvalRisk = batches.some((b) => b.status === 'pending' && !batchApprovals(db, b).bothValid);
      // 只有“有历史报告但没有当前有效报告”才算报告过期；旧报告过期但有新 current 不算。
      const reportRisk = batches.some(
        (b) => !currentReport(db, b.id, today) && visible.reports.some((r) => r.batchId === b.id),
      );
      const risks: string[] = [];
      if (affected) risks.push('延期影响');
      if (approvalRisk) risks.push('审批未完成');
      if (reportRisk) risks.push('报告已过期');
      return { project, tasks, done, nextMilestone, risks };
    });

  const create = async () => {
    setPending(true);
    setError('');
    setFieldErrors({});
    const payload = {
      name: form.name,
      description: form.description,
      startDate: form.startDate || undefined,
      endDate: form.endDate || undefined,
      dailyHoursPerMember: Number(form.dailyHoursPerMember),
    };
    try {
      const result = await api.createProject(payload, submitIntent.keyFor(payload));
      submitIntent.reset();
      push('项目已创建', 'success');
      setCreateOpen(false);
      navigate(`/projects/${result.projectId}`);
    } catch (err) {
      setFieldErrors(fieldErrorsOf(err));
      setError(formMessageOf(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="项目"
        description="仅展示当前身份可访问的项目；管理员可看到全部项目。跨项目数据按权限裁剪。"
        meta={<span>{visible.projects.length} 个可访问项目</span>}
        actions={canCreate ? <Button variant="primary" onClick={() => { setForm({ name: '', description: '', startDate: '', endDate: '', dailyHoursPerMember: 4 }); setError(''); setFieldErrors({}); setCreateOpen(true); }}>新建项目</Button> : null}
      />
      {visible.projects.length === 0 ? (
        <EmptyState title="还没有可访问的项目" description="请让管理员把你加入项目。" action={<Button onClick={() => navigate('/tasks')}>返回全部任务</Button>} />
      ) : (
        <div className="project-grid">
          {projectMeta.map(({ project, tasks, done, nextMilestone, risks }) => (
            <ProjectCard
              key={project.id}
              project={project}
              memberCount={project.memberIds.length}
              total={tasks.length}
              done={done}
              nextMilestone={nextMilestone}
              risks={risks}
              status={nextMilestone ? milestoneStatus(db, nextMilestone, today) : undefined}
            />
          ))}
        </div>
      )}

      <Dialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="新建项目"
        description="创建者自动成为项目负责人与成员，并自动创建项目清单。"
        footer={<><Button onClick={() => setCreateOpen(false)}>取消</Button><Button variant="primary" pending={pending} onClick={() => void create()} disabled={!form.name.trim()}>创建项目</Button></>}
      >
        {error ? <div className="error-panel" role="alert">{error}</div> : null}
        <Field label="项目名称" htmlFor="project-name" required help="1–60 个字符。" error={fieldErrors.name}>
          <input id="project-name" value={form.name} maxLength={60} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="描述" htmlFor="project-desc" help="不超过 1000 字符。" error={fieldErrors.description}>
          <textarea id="project-desc" value={form.description} maxLength={1000} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </Field>
        <div className="field-row">
          <Field label="计划开始" htmlFor="project-start" error={fieldErrors.startDate}><input id="project-start" type="date" value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} /></Field>
          <Field label="计划结束" htmlFor="project-end" error={fieldErrors.endDate}><input id="project-end" type="date" value={form.endDate} onChange={(e) => setForm({ ...form, endDate: e.target.value })} /></Field>
        </div>
        <Field label="单成员单日工时上限" htmlFor="project-hours" help="0.5–24 小时，步长 0.5；默认 4 小时。" error={fieldErrors.dailyHoursPerMember}>
          <input id="project-hours" type="number" min={0.5} max={24} step={0.5} value={form.dailyHoursPerMember} onChange={(e) => setForm({ ...form, dailyHoursPerMember: Number(e.target.value) })} />
        </Field>
      </Dialog>
    </div>
  );
}

function ProjectCard({ project, memberCount, total, done, nextMilestone, risks, status }: {
  project: Project;
  memberCount: number;
  total: number;
  done: number;
  nextMilestone?: { id: string; name: string; date: string };
  risks: string[];
  status?: 'done' | 'risk' | 'planned';
}) {
  const progress = total === 0 ? 0 : Math.round((done / total) * 100);
  return (
    <article className="project-card">
      <div className="project-card-head">
        <div>
          <h2><Link to={`/projects/${project.id}`}>{project.name}</Link></h2>
          <p className="muted small">{project.description || '暂无描述'}</p>
        </div>
        <Badge tone={risks.length ? 'warning' : 'success'}>{risks.length ? '有风险' : '正常'}</Badge>
      </div>
      <dl className="project-stats">
        <div><dt>成员</dt><dd>{memberCount}</dd></div>
        <div><dt>任务</dt><dd>{done}/{total}</dd></div>
        <div><dt>进度</dt><dd>{progress}%</dd></div>
      </dl>
      <div className="progress-track" aria-hidden="true"><div className="progress-fill" style={{ width: `${progress}%` }} /></div>
      <p className="small">
        {nextMilestone ? (
          <>下一个里程碑：<strong>{nextMilestone.name}</strong> · {nextMilestone.date} {status ? <Badge tone={status === 'risk' ? 'danger' : status === 'done' ? 'success' : 'neutral'}>{status === 'risk' ? '有风险' : status === 'done' ? '已完成' : '计划中'}</Badge> : null}</>
        ) : '暂无里程碑'}
      </p>
      {risks.length ? <div className="inline-list">{risks.map((risk) => <Badge key={risk} tone="warning">{risk}</Badge>)}</div> : null}
      <div className="project-card-foot">
        <Link className="btn btn-secondary btn-sm" to={`/projects/${project.id}?tab=overview`}>概览</Link>
        <Link className="btn btn-secondary btn-sm" to={`/projects/${project.id}?tab=plan`}>计划</Link>
        <Link className="btn btn-secondary btn-sm" to={`/projects/${project.id}?tab=workload`}>工时</Link>
      </div>
    </article>
  );
}
