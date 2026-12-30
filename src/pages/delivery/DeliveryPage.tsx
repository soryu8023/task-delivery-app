import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAppState } from '../../store/hooks';
import { asDatabase } from '../../services/projection';
import { batchApprovals, approvalStatusLabel, approvalStatusTone } from '../../domain/approval';
import { reportHistory, reportStatus } from '../../domain/risk';
import { fieldErrorsOf, formMessageOf } from '../../domain/errors';
import { BATCH_PHASE_LABEL, batchPhase, batchPhaseTone } from '../../domain/batch';
import * as api from '../../services/api';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import { isServerMode } from '../../store/app-store';
import { Badge, Button, Dialog, EmptyState, Field, PageHeader, useToast } from '../../components/ui';


export function DeliveryPage() {
  const { visible, today } = useAppState();
  const navigate = useNavigate();
  const { push } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [form, setForm] = useState({
    name: '',
    projectId: '',
    productApproverId: '',
    testApproverId: '',
    taskIds: [] as string[],
  });
  const submitIntent = useSubmitIntent();

  if (!visible) return null;
  const db = asDatabase(visible);
  const createProjects = visible.projects.filter((p) => visible.projectCaps[p.id]?.createBatch);
  const selectedProject = visible.projects.find((p) => p.id === form.projectId);
  const projectTasks = visible.tasks.filter((t) => t.projectId === form.projectId && t.status !== 'archived');
  const approvers = visible.users.filter((u) => u.roles.includes('productApprover') || u.roles.includes('testApprover') || u.roles.includes('admin'));

  const openCreate = () => {
    const first = createProjects[0];
    setForm({ name: '', projectId: first?.id ?? '', productApproverId: '', testApproverId: '', taskIds: [] });
    setError('');
    setFieldErrors({});
    setCreateOpen(true);
  };

  const create = async () => {
    setPending(true);
    setError('');
    setFieldErrors({});
    const payload = {
      name: form.name,
      projectId: form.projectId,
      taskIds: form.taskIds,
      productApproverId: form.productApproverId || undefined,
      testApproverId: form.testApproverId || undefined,
    };
    try {
      const result = await api.createBatch(payload, submitIntent.keyFor(payload));
      submitIntent.reset();
      push(isServerMode ? '交付批次已创建（草稿，无候选；设置当前候选后进入审批中）' : '交付批次已创建（v1 候选，草稿）', 'success');
      setCreateOpen(false);
      navigate(`/delivery/${result.batchId}`);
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
        title="交付批次"
        description="每个批次按候选版本隔离材料与审批；产品与测试两侧审批都有效后才能确认交付。"
        meta={<span>{visible.batches.length} 个可访问批次</span>}
        actions={createProjects.length ? <Button variant="primary" onClick={openCreate}>新建交付批次</Button> : null}
      />

      {visible.batches.length === 0 ? (
        <EmptyState title="还没有交付批次" description="项目负责人或管理员可以创建批次，选择同项目任务与承诺日期。" action={createProjects.length ? <Button onClick={openCreate}>新建交付批次</Button> : undefined} />
      ) : (
        <div className="batch-grid">
          {visible.batches.map((batch) => {
            const project = visible.projects.find((p) => p.id === batch.projectId);
            const candidate = visible.candidates.find((c) => c.id === batch.currentCandidateId);
            const approvals = batchApprovals(db, batch);
            const reports = reportHistory(db, batch.id);
            const current = reports.find((r) => !reportStatus(db, r, today).stale);
            const phase = batchPhase(batch, approvals.bothValid);
            return (
              <article className="batch-card" key={batch.id}>
                <div className="batch-head">
                  <div>
                    <h2><Link to={`/delivery/${batch.id}`}>{batch.name}</Link></h2>
                    <p className="muted small">{project?.name ?? '—'} · 承诺 {batch.promiseDate}</p>
                  </div>
                  <Badge tone={batchPhaseTone(phase)}>{BATCH_PHASE_LABEL[phase]}</Badge>
                </div>
                <dl className="batch-meta">
                  <div><dt>当前候选</dt><dd>{candidate?.label ?? '—'}</dd></div>
                  <div><dt>任务</dt><dd>{batch.taskIds.length}</dd></div>
                  <div><dt>报告</dt><dd>{current ? '当前有效' : reports.length ? '已过期' : '未生成'}</dd></div>
                </dl>
                <div className="approval-mini">
                  <span>产品 <Badge tone={approvalStatusTone(approvals.product.status)}>{approvalStatusLabel(approvals.product.status)}</Badge></span>
                  <span>测试 <Badge tone={approvalStatusTone(approvals.test.status)}>{approvalStatusLabel(approvals.test.status)}</Badge></span>
                  {phase === 'delivered' ? <Badge tone="success">已交付 / 只读</Badge> : phase === 'cancelled' ? <Badge tone="neutral">已取消 / 只读</Badge> : phase === 'pending_confirmation' && approvals.bothValid ? <Badge tone="success">可确认交付</Badge> : <span className="muted small">确认交付不可用</span>}
                </div>
                <div className="batch-foot">
                  <Link className="btn btn-secondary btn-sm" to={`/delivery/${batch.id}`}>查看批次</Link>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <Dialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="新建交付批次"
        width="lg"
        description={isServerMode ? '创建后为草稿且无候选；设置当前候选后才进入审批中。审批不强制材料下限。' : '创建后为草稿并生成 v1 候选；演示模式可在批次详情提交审批。'}
        footer={<><Button onClick={() => setCreateOpen(false)}>取消</Button><Button variant="primary" pending={pending} onClick={() => void create()} disabled={!form.name.trim() || !form.projectId || form.taskIds.length === 0}>创建批次</Button></>}
      >
        {error ? <div className="error-panel" role="alert">{error}</div> : null}
        <Field label="批次名称" htmlFor="batch-name" required help="1–60 个字符。" error={fieldErrors.name}>
          <input id="batch-name" value={form.name} maxLength={60} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="所属项目" htmlFor="batch-project" required error={fieldErrors.projectId} help="批次承诺日期只读展示项目已确认承诺，不支持在批次上单独编辑。">
          <select id="batch-project" value={form.projectId} onChange={(e) => setForm({ ...form, projectId: e.target.value, taskIds: [], productApproverId: '', testApproverId: '' })}>
            <option value="">请选择</option>
            {createProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </Field>
        <fieldset className="field">
          <legend>关联任务（至少 1 个，必须同项目）</legend>
          {!selectedProject ? <p className="muted small">请先选择项目。</p> : projectTasks.length === 0 ? <p className="muted small">该项目还没有任务。</p> : (
            <div className="checkbox-list">
              {projectTasks.map((t) => (
                <label key={t.id} className="checkbox-row">
                  <input type="checkbox" checked={form.taskIds.includes(t.id)} onChange={(e) => setForm({ ...form, taskIds: e.target.checked ? [...form.taskIds, t.id] : form.taskIds.filter((id) => id !== t.id) })} />
                  {t.title} <span className="muted small">{t.dueDate ?? '无截止'} · {t.priority}</span>
                </label>
              ))}
            </div>
          )}
          {fieldErrors.taskIds ? <p className="field-error" role="alert">{fieldErrors.taskIds}</p> : null}
        </fieldset>
        <div className="field-row">
          <Field label="产品审批人" htmlFor="batch-product-approver" help="需具备产品审批角色。" error={fieldErrors.productApproverId}>
            <select
              id="batch-product-approver"
              value={form.productApproverId}
              onChange={(e) => setForm((prev) => ({
                ...prev,
                productApproverId: e.target.value,
                // 产品审批人切换为当前测试审批人时，必须同步清空，避免下拉显示“暂不指派”但提交仍带旧值。
                testApproverId: prev.testApproverId === e.target.value ? '' : prev.testApproverId,
              }))}
            >
              <option value="">暂不指派</option>
              {approvers.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </Field>
          <Field label="测试审批人" htmlFor="batch-test-approver" help="不能与产品审批人为同一账号。" error={fieldErrors.testApproverId}>
            <select id="batch-test-approver" value={form.testApproverId} onChange={(e) => setForm({ ...form, testApproverId: e.target.value })}>
              <option value="">暂不指派</option>
              {approvers.filter((u) => u.id !== form.productApproverId).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </Field>
        </div>
      </Dialog>
    </div>
  );
}
