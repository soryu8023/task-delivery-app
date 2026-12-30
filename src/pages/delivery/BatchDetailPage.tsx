import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAppState } from '../../store/hooks';
import { asDatabase } from '../../services/projection';
import { approvalHistory, approvalStatusLabel, approvalStatusTone, batchApprovals, latestEvidenceByPurpose } from '../../domain/approval';
import { reportHistory, reportStatus } from '../../domain/risk';
import { BATCH_PHASE_LABEL, batchPhase, batchPhaseTone, isBatchReadOnly } from '../../domain/batch';
import { isServerMode } from '../../store/app-store';
import { formatDateTime } from '../../domain/date';
import { isServiceError, messageOf } from '../../domain/errors';
import type { ApprovalSide, Audience, Evidence, EvidenceKind } from '../../domain/types';
import * as api from '../../services/api';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import { getFile } from '../../services/file-store';
import { Badge, Button, ConfirmDialog, Dialog, EmptyState, Field, PageHeader, Section, useToast } from '../../components/ui';
import { ForbiddenPage } from '../errors/ForbiddenPage';
import { NotFoundPage } from '../errors/NotFoundPage';

const AUDIENCE_LABEL: Record<Audience, string> = { product: '产品侧材料', test: '测试侧材料', shared: '共同材料' };
const KIND_LABEL: Record<EvidenceKind, string> = { file: '文件', link: '链接', note: '文本' };

interface EvidenceForm {
  purpose: string;
  audience: Audience;
  kind: EvidenceKind;
  title: string;
  url: string;
  text: string;
  file: File | null;
}

const EMPTY_EVIDENCE: EvidenceForm = { purpose: '', audience: 'product', kind: 'file', title: '', url: '', text: '', file: null };

function dialogMessage(error: unknown): string {
  if (isServiceError(error) && error.fieldErrors) {
    return `请检查表单：${Object.values(error.fieldErrors).join('；')}`;
  }
  return messageOf(error);
}

export function BatchDetailPage() {
  const { visible, today, limits } = useAppState();
  const maxUploadMb = limits?.maxUploadMb ?? 50;
  const { batchId } = useParams();
  const navigate = useNavigate();
  const { push } = useToast();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [candidateOpen, setCandidateOpen] = useState(false);
  const [candidateForm, setCandidateForm] = useState({ label: '', notes: '' });
  const [editOpen, setEditOpen] = useState(false);
  const [editForm, setEditForm] = useState({
    name: '',
    taskIds: [] as string[],
    productApproverId: '',
    testApproverId: '',
  });
  const [switchTarget, setSwitchTarget] = useState<string | null>(null);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [evidenceForm, setEvidenceForm] = useState<EvidenceForm>(EMPTY_EVIDENCE);
  const [approvalDialog, setApprovalDialog] = useState<{ side: ApprovalSide; mode: 'approve' | 'reject' } | null>(null);
  const [approvalComment, setApprovalComment] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [historySide, setHistorySide] = useState<ApprovalSide | null>(null);
  const submitIntent = useSubmitIntent();

  const batch = visible?.batches.find((b) => b.id === batchId);
  const db = useMemo(() => (visible ? asDatabase(visible) : null), [visible]);

  if (!visible || !db) return null;
  if (!batch) {
    return batchId && api.entityExists('batch', batchId) ? <ForbiddenPage /> : <NotFoundPage />;
  }

  const project = visible.projects.find((p) => p.id === batch.projectId);
  const caps = visible.batchCaps[batch.id];
  const candidate = visible.candidates.find((c) => c.id === batch.currentCandidateId);
  const candidates = visible.candidates.filter((c) => c.batchId === batch.id).sort((a, b) => b.versionNo - a.versionNo);
  const approvals = batchApprovals(db, batch);
  const batchTasks = batch.taskIds.map((id) => visible.tasks.find((t) => t.id === id)).filter((t): t is NonNullable<typeof t> => !!t);
  const currentEvidence = candidate ? latestEvidenceByPurpose(visible.evidence, candidate.id) : [];
  const projectTasks = visible.tasks.filter((t) => t.projectId === batch.projectId && t.status !== 'archived');
  const approvers = visible.users.filter((u) => u.roles.includes('productApprover') || u.roles.includes('testApprover') || u.roles.includes('admin'));
  const reports = reportHistory(db, batch.id);
  const currentReport = reports.find((r) => !reportStatus(db, r, today).stale);
  const phase = batchPhase(batch, approvals.bothValid);
  const locked = isBatchReadOnly(phase);
  const canManage = caps.manage && !locked;
  const canUploadEvidence = caps.uploadEvidence && (phase === 'approving' || phase === 'pending_confirmation');
  const canGenerateReport = caps.generateReport && (phase === 'approving' || phase === 'pending_confirmation' || phase === 'delivered');

  const submit = async () => {
    setPending(true);
    setError('');
    try {
      await api.submitBatch(batch.id, submitIntent.keyFor({ batchId: batch.id, action: 'submit' }));
      submitIntent.reset();
      push(isServerMode ? '已设置当前候选，批次进入审批中' : '批次已提交审批', 'success');
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setPending(false);
    }
  };

  const cancel = async () => {
    setPending(true);
    setError('');
    try {
      await api.cancelBatch(batch.id, submitIntent.keyFor({ batchId: batch.id, action: 'cancel' }));
      submitIntent.reset();
      push('批次已取消，候选、材料与审批记录保留为只读', 'success');
      setCancelOpen(false);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setPending(false);
    }
  };

  const doSwitch = async () => {
    if (!switchTarget) return;
    setPending(true);
    setError('');
    try {
      await api.switchCandidate(batch.id, switchTarget, submitIntent.keyFor({ batchId: batch.id, candidateId: switchTarget, action: 'switch' }));
      submitIntent.reset();
      push('候选版本已切换，双方审批需要重新确认', 'success');
      setSwitchTarget(null);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setPending(false);
    }
  };

  const openEdit = () => {
    setEditForm({
      name: batch.name,
      taskIds: [...batch.taskIds],
      productApproverId: batch.productApproverId ?? '',
      testApproverId: batch.testApproverId ?? '',
    });
    setDialogError('');
    setEditOpen(true);
  };

  const saveEdit = async () => {
    setPending(true);
    setDialogError('');
    try {
      const payload = {
        name: editForm.name,
        taskIds: editForm.taskIds,
        productApproverId: editForm.productApproverId || undefined,
        testApproverId: editForm.testApproverId || undefined,
      };
      await api.updateBatch(batch.id, payload, submitIntent.keyFor({ batchId: batch.id, action: 'edit', payload }));
      submitIntent.reset();
      push('批次已更新', 'success');
      setEditOpen(false);
    } catch (err) {
      setDialogError(dialogMessage(err));
    } finally {
      setPending(false);
    }
  };

  const createCandidate = async () => {
    setPending(true);
    setDialogError('');
    try {
      await api.createCandidate(batch.id, candidateForm.label, candidateForm.notes, submitIntent.keyFor({ batchId: batch.id, action: 'candidate', ...candidateForm }));
      submitIntent.reset();
      push(isServerMode ? '新候选已创建；请在候选列表设为当前候选后进入审批中' : '新候选已创建并切换', 'success');
      setCandidateOpen(false);
      setCandidateForm({ label: '', notes: '' });
    } catch (err) {
      setDialogError(dialogMessage(err));
    } finally {
      setPending(false);
    }
  };

  const openEvidence = (audience: Audience, purpose = '') => {
    setEvidenceForm({ ...EMPTY_EVIDENCE, audience, purpose });
    setDialogError('');
    setEvidenceOpen(true);
  };

  const uploadEvidence = async () => {
    setPending(true);
    setDialogError('');
    try {
      if (!evidenceForm.file) throw new Error('文件必填');
      if (evidenceForm.file.size > maxUploadMb * 1024 * 1024) throw new Error(`文件不能超过 ${maxUploadMb} MB`);
      const fileBytes = new Uint8Array(await evidenceForm.file.arrayBuffer());
      const payload = {
        purpose: evidenceForm.purpose,
        audience: evidenceForm.audience,
        kind: 'file' as const,
        title: evidenceForm.title,
        fileName: evidenceForm.file.name,
        size: evidenceForm.file.size,
        fileType: evidenceForm.file.type,
        fileBytes,
      };
      // 文件字节不参与签名；用文件元信息区分不同提交意图。
      const result = await api.addEvidence(batch.id, payload, submitIntent.keyFor({ batchId: batch.id, action: 'evidence', ...payload, fileBytes: undefined }));
      submitIntent.reset();
      push(result.identicalReupload ? `已上传 v${result.versionNo}，内容相同（原样重传），审批保持有效` : `已上传 v${result.versionNo}`, 'success');
      setEvidenceOpen(false);
      setEvidenceForm(EMPTY_EVIDENCE);
    } catch (err) {
      setDialogError(dialogMessage(err));
    } finally {
      setPending(false);
    }
  };

  const doApproval = async () => {
    if (!approvalDialog) return;
    setPending(true);
    setDialogError('');
    try {
      const intentPayload = { batchId: batch.id, action: 'approval', side: approvalDialog.side, mode: approvalDialog.mode, comment: approvalComment };
      if (approvalDialog.mode === 'approve') {
        await api.approveSide(batch.id, approvalDialog.side, approvalComment, submitIntent.keyFor(intentPayload));
        push('审批已通过', 'success');
      } else {
        await api.rejectSide(batch.id, approvalDialog.side, approvalComment, submitIntent.keyFor(intentPayload));
        push('审批已拒绝', 'success');
      }
      submitIntent.reset();
      setApprovalDialog(null);
      setApprovalComment('');
    } catch (err) {
      setDialogError(dialogMessage(err));
    } finally {
      setPending(false);
    }
  };

  const generate = async () => {
    setPending(true);
    setError('');
    try {
      const result = await api.generateRiskReport(batch.id, submitIntent.keyFor({ batchId: batch.id, action: 'report' }));
      submitIntent.reset();
      push('风险报告已生成', 'success');
      navigate(`/delivery/${batch.id}/reports/${result.reportId}`);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setPending(false);
    }
  };

  const confirm = async () => {
    setPending(true);
    setError('');
    try {
      await api.confirmDelivery(batch.id, submitIntent.keyFor({ batchId: batch.id, action: 'confirm' }));
      submitIntent.reset();
      push('交付已确认，批次转为只读', 'success');
      setConfirmOpen(false);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div>
      <PageHeader
        title={batch.name}
        description={`${project?.name ?? '—'} · 承诺 ${batch.promiseDate} · 当前候选 ${candidate?.label ?? '—'} · 审批轮次 ${batch.approvalEpoch}`}
        meta={
          <div className="inline-list">
            <Badge tone={batchPhaseTone(phase)}>{BATCH_PHASE_LABEL[phase]}</Badge>
            <span>{batch.taskIds.length} 个关联任务</span>
            {locked ? <span className="muted small">{BATCH_PHASE_LABEL[phase]}批次只读</span> : null}
          </div>
        }
        actions={
          <>
            {phase === 'draft' && caps.manage ? <Button onClick={openEdit}>编辑批次</Button> : null}
            {phase === 'draft' && canManage ? (
              <Button
                variant="primary"
                pending={pending}
                onClick={() => void submit()}
                disabled={candidates.length === 0}
                title={candidates.length === 0 ? '请先新建候选版本，再设置当前候选进入审批' : '设置当前候选后批次进入审批中；审批不强制材料下限'}
              >
                设置当前候选并进入审批
              </Button>
            ) : null}
            {isServerMode && (phase === 'draft' || phase === 'approving') && canManage ? (
              <Button variant="danger" onClick={() => setCancelOpen(true)}>取消批次</Button>
            ) : null}
            {locked && reports.length > 0 ? <Link className="btn btn-secondary" to={`/delivery/${batch.id}/reports/${reports[0].id}`}>查看报告</Link> : null}
            {!locked && currentReport ? <Link className="btn btn-secondary" to={`/delivery/${batch.id}/reports/${currentReport.id}`}>查看当前报告</Link> : null}
          </>
        }
      />

      <div className="inline-list" style={{ marginBottom: 12 }}>
        <Link className="btn btn-secondary btn-sm" to="/delivery">返回批次列表</Link>
        <Link className="btn btn-secondary btn-sm" to={`/projects/${batch.projectId}?tab=plan`}>查看项目计划</Link>
      </div>

      {error ? <div className="error-panel" role="alert">{error}</div> : null}
      {!locked && phase === 'approving' ? (
        <div className="notice notice-warning" role="status">批次审批中：{approvals.confirmBlockReason ?? '需产品与测试双方审批均有效后才能确认交付。'}</div>
      ) : null}
      {phase === 'draft' ? (
        <div className="notice" role="status">草稿批次尚未设置当前候选；新建候选并设为当前候选后才进入审批中。草稿不生成正式风险报告。</div>
      ) : null}

      <Section
        title="候选版本"
        description={isServerMode ? '候选内容不可修改，只能新建；新建不会自动切换，设置当前候选后才进入审批中。' : '候选内容不可修改，只能新建；演示模式新建后会立即切换。'}
        actions={canManage ? <><Button onClick={() => { setDialogError(''); setCandidateOpen(true); }}>新建候选</Button></> : null}
      >
        <div className="candidate-list">
          {candidates.map((c) => (
            <div key={c.id} className={`candidate-item ${c.id === batch.currentCandidateId ? 'is-current' : ''}`}>
              <div>
                <strong>{c.label}</strong>
                <p className="muted small">{c.notes || '无说明'} · 创建于 {formatDateTime(c.createdAt)}</p>
              </div>
              <div className="inline-list">
                {c.id === batch.currentCandidateId ? <Badge tone="primary">当前候选</Badge> : canManage ? <Button size="sm" onClick={() => setSwitchTarget(c.id)}>{phase === 'draft' ? '设为当前候选' : '切换到此候选'}</Button> : <Badge>历史候选</Badge>}
              </div>
            </div>
          ))}
        </div>
      </Section>

      <Section
        title="验收材料"
        description={`按候选隔离，当前候选：${candidate?.label ?? '—'}。同一用途一个当前版本，重新上传保留历史；同内容原样重传不改变审批集合指纹。`}
      >
        {(['product', 'test', 'shared'] as Audience[]).map((audience) => {
          const items = currentEvidence.filter((e) => e.audience === audience);
          return (
            <div className="evidence-group" key={audience}>
              <div className="evidence-group-head">
                <h3>{AUDIENCE_LABEL[audience]}</h3>
                {canUploadEvidence ? <Button size="sm" onClick={() => openEvidence(audience)}>上传{audience === 'shared' ? '共同' : ''}材料</Button> : null}
              </div>
              {items.length === 0 ? <p className="muted small">当前候选没有{AUDIENCE_LABEL[audience]}。</p> : (
                <div className="evidence-list">
                  {items.map((e) => (
                    <EvidenceCard key={e.id} evidence={e} all={visible.evidence.filter((x) => x.candidateId === e.candidateId && x.purpose === e.purpose)} userName={(id) => visible.users.find((u) => u.id === id)?.name ?? id} />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </Section>

      <Section title="双审批" description="审批绑定当前候选、材料集合指纹与审批轮次；仅被指派的对应审批人可操作。">
        <div className="approval-grid">
          {(['product', 'test'] as ApprovalSide[]).map((side) => {
            const view = side === 'product' ? approvals.product : approvals.test;
            const canAct = phase === 'approving' && (side === 'product' ? caps.approveProduct : caps.approveTest) && view.status !== 'approved' && view.evidence.length > 0;
            const assigned = visible.users.find((u) => u.id === view.assignedUserId);
            const acted = visible.users.find((u) => u.id === view.record?.actedBy);
            const reassignments = (batch.approverHistory ?? []).filter((entry) => entry.side === side);
            return (
              <div className="approval-card" key={side}>
                <div className="approval-head">
                  <h3>{side === 'product' ? '产品侧审批' : '测试侧审批'}</h3>
                  <Badge tone={approvalStatusTone(view.status)}>{approvalStatusLabel(view.status)}</Badge>
                </div>
                <dl className="kv">
                  <dt>审批人</dt><dd>{assigned?.name ?? '未指派'}</dd>
                  <dt>操作人</dt><dd>{acted?.name ?? '—'}</dd>
                  <dt>时间</dt><dd>{formatDateTime(view.record?.actedAt)}</dd>
                  <dt>意见</dt><dd>{view.record?.comment ?? '—'}</dd>
                  <dt>依据</dt><dd>{view.evidence.length ? view.evidence.map((e) => `${e.purpose} v${e.versionNo} · ${e.contentHash.slice(0, 8)}`).join('；') : '无材料'}</dd>
                </dl>
                {view.reasons.length ? <div className="notice notice-warning">{view.reasons.join('；')}</div> : null}
                {reassignments.length ? (
                  <details className="reassign-log">
                    <summary>审批人改派记录（{reassignments.length}）</summary>
                    <ul className="snapshot-list">
                      {reassignments.map((entry) => (
                        <li key={`${entry.side}-${entry.changedAt}-${entry.invalidatedApproval?.id ?? 'none'}`}>
                          {visible.users.find((u) => u.id === entry.previousApproverId)?.name ?? '未指派'}
                          {' → '}
                          {visible.users.find((u) => u.id === entry.newApproverId)?.name ?? '未指派'}
                          {' · '}
                          {formatDateTime(entry.changedAt)}
                          {' · 操作人 '}
                          {visible.users.find((u) => u.id === entry.changedBy)?.name ?? '—'}
                          {entry.invalidatedApproval ? (
                            <>
                              {'；原审批 '}
                              {visible.users.find((u) => u.id === entry.invalidatedApproval?.actedBy)?.name ?? '—'}
                              {' '}
                              {formatDateTime(entry.invalidatedApproval.actedAt)}
                              {' 已失效'}
                            </>
                          ) : '；原无有效审批'}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
                {canAct ? (
                  <div className="inline-list" style={{ marginTop: 10 }}>
                    <Button size="sm" variant="primary" onClick={() => { setApprovalComment(''); setDialogError(''); setApprovalDialog({ side, mode: 'approve' }); }}>通过</Button>
                    <Button size="sm" variant="danger" onClick={() => { setApprovalComment(''); setDialogError(''); setApprovalDialog({ side, mode: 'reject' }); }}>拒绝</Button>
                  </div>
                ) : null}
                <button type="button" className="text-btn" onClick={() => setHistorySide(side)}>查看审批历史（{approvalHistory(db, batch, side).length}）</button>
              </div>
            );
          })}
        </div>
        <div className="delivery-confirm-bar">
          <div>
            <strong>{BATCH_PHASE_LABEL[phase]}</strong>
            <p className="muted small">
              {phase === 'delivered'
                ? `已于 ${batch.deliveredAt ? formatDateTime(batch.deliveredAt) : '—'} 确认交付，批次只读。`
                : phase === 'cancelled'
                  ? '批次已取消，候选、材料与审批记录只读。'
                  : phase === 'pending_confirmation'
                    ? `${approvals.bothValid ? '双审批均有效，可以确认交付。' : approvals.confirmBlockReason ?? '双审批未全部有效。'}${!caps.confirmDelivery ? ' 当前身份不能确认交付。' : ''}`
                    : `${approvals.confirmBlockReason ?? '双方审批均有效后才能确认交付。'}${!caps.confirmDelivery ? ' 当前身份不能确认交付。' : ''}`}
            </p>
          </div>
          {locked ? <Badge tone={phase === 'delivered' ? 'success' : 'neutral'}>只读</Badge> : (
            <Button variant={phase === 'pending_confirmation' ? 'primary' : 'secondary'} disabled={phase !== 'pending_confirmation' || !approvals.bothValid || !caps.confirmDelivery} onClick={() => setConfirmOpen(true)}>确认交付</Button>
          )}
        </div>
      </Section>

      <Section
        title="风险报告"
        description={phase === 'draft'
          ? '草稿批次不生成正式风险报告，只显示实时风险摘要；设置当前候选并进入审批后可生成。'
          : phase === 'cancelled'
            ? '已取消批次只读；历史报告保留，不能重新生成。'
            : currentReport
              ? '报告生成后默认展示最新；依据未变时旧报告仍保留，也可随时主动再次生成。底层数据变化后旧报告会自动标记过期。'
              : '报告基于生成时刻的候选、材料版本、审批、承诺日期与任务数据；过期报告或有效报告均可生成/重新生成，旧报告保留。'}
        actions={canGenerateReport
          ? <Button onClick={() => void generate()} pending={pending}>{reports.length ? '重新生成风险报告' : '生成风险报告'}</Button>
          : reports.length
            ? <Badge tone={currentReport ? 'success' : 'warning'}>{currentReport ? '当前报告有效' : '报告已过期'}</Badge>
            : null}
      >
        {reports.length === 0 ? <EmptyState title="尚未生成报告" description="生成后包含风险原因、受影响任务与日期、下一步联系人与原始记录。" /> : (
          <div className="table-wrap">
            <table className="data-table">
              <caption>风险报告历史（倒序）</caption>
              <thead><tr><th scope="col">状态</th><th scope="col">生成时间</th><th scope="col">生成人</th><th scope="col">依据</th><th scope="col">操作</th></tr></thead>
              <tbody>
                {reports.map((report) => {
                  const status = reportStatus(db, report, today);
                  return (
                    <tr key={report.id}>
                      <td>{status.stale ? <Badge tone="warning">已过期</Badge> : <Badge tone="success">当前有效</Badge>}</td>
                      <td>{formatDateTime(report.generatedAt)}</td>
                      <td>{visible.users.find((u) => u.id === report.generatedBy)?.name ?? '—'}</td>
                      <td>{status.stale ? status.basedOn : report.content.basedOn}</td>
                      <td>
                        <div className="row-actions">
                          <Link className="btn btn-secondary btn-sm" to={`/delivery/${batch.id}/reports/${report.id}`}>查看</Link>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title="关联任务" description="带交付批次的任务只能手工或批量移动到同项目清单。">
        <ul className="dependency-list">
          {batchTasks.map((t) => (
            <li key={t.id}>
              <Link to={`/tasks/${t.id}`}>{t.title}</Link>
              <span className="inline-list">
                <Badge tone={t.status === 'done' ? 'success' : t.status === 'archived' ? 'neutral' : 'primary'}>{t.status === 'done' ? '已完成' : t.status === 'archived' ? '已归档' : '进行中'}</Badge>
                <span className="muted small">{t.dueDate ?? '无截止'} · {t.assigneeId ? visible.users.find((u) => u.id === t.assigneeId)?.name ?? '未知' : '未分配'}</span>
              </span>
            </li>
          ))}
        </ul>
      </Section>

      <ConfirmDialog
        open={cancelOpen}
        title="取消批次？"
        description="取消后批次进入已取消状态，候选、材料与审批记录保留为只读；已交付或待确认交付批次不能取消。"
        confirmLabel="取消批次"
        danger
        pending={pending}
        onCancel={() => setCancelOpen(false)}
        onConfirm={() => void cancel()}
      />

      <Dialog
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title="编辑交付批次"
        description="可修正批次名称、关联任务与两侧审批人；批次承诺只读展示项目已确认承诺，已交付批次不可编辑。"
        width="lg"
        footer={<><Button onClick={() => setEditOpen(false)}>取消</Button><Button variant="primary" pending={pending} onClick={() => void saveEdit()} disabled={!editForm.name.trim() || editForm.taskIds.length === 0}>保存批次</Button></>}
      >
        {dialogError ? <div className="error-panel" role="alert">{dialogError}</div> : null}
        <Field label="批次名称" htmlFor="edit-batch-name" required help="1–60 个字符。">
          <input id="edit-batch-name" value={editForm.name} maxLength={60} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} />
        </Field>
        <fieldset className="field">
          <legend>关联任务（至少 1 个，必须同项目）</legend>
          <div className="checkbox-list">
            {projectTasks.map((t) => (
              <label key={t.id} className="checkbox-row">
                <input
                  type="checkbox"
                  checked={editForm.taskIds.includes(t.id)}
                  onChange={(e) => setEditForm({
                    ...editForm,
                    taskIds: e.target.checked ? [...editForm.taskIds, t.id] : editForm.taskIds.filter((id) => id !== t.id),
                  })}
                />
                {t.title} <span className="muted small">{t.status === 'done' ? '已完成' : '进行中'}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="field-row">
          <Field label="产品审批人" htmlFor="edit-batch-product" help="需具备产品审批角色。">
            <select id="edit-batch-product" value={editForm.productApproverId} onChange={(e) => setEditForm((prev) => ({
              ...prev,
              productApproverId: e.target.value,
              testApproverId: prev.testApproverId === e.target.value ? '' : prev.testApproverId,
            }))}>
              <option value="">暂不指派</option>
              {approvers.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </Field>
          <Field label="测试审批人" htmlFor="edit-batch-test" help="不能与产品审批人为同一账号。">
            <select id="edit-batch-test" value={editForm.testApproverId} onChange={(e) => setEditForm({ ...editForm, testApproverId: e.target.value })}>
              <option value="">暂不指派</option>
              {approvers.filter((u) => u.id !== editForm.productApproverId).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </Field>
        </div>

      </Dialog>

      <Dialog
        open={candidateOpen}
        onClose={() => setCandidateOpen(false)}
        title="新建候选版本"
        description={isServerMode ? '创建后不会自动切换；请在候选列表点击“设为当前候选”，之后批次进入审批中。' : '创建后立即切换为当前候选，审批轮次 +1，双方需要重新确认。'}
        footer={<><Button onClick={() => setCandidateOpen(false)}>取消</Button><Button variant="primary" pending={pending} onClick={() => void createCandidate()}>{isServerMode ? '创建候选' : '创建并切换'}</Button></>}
      >
        {dialogError ? <div className="error-panel" role="alert">{dialogError}</div> : null}
        <Field label="候选标签" htmlFor="candidate-label" help="留空将自动使用 vN。">
          <input id="candidate-label" value={candidateForm.label} maxLength={60} onChange={(e) => setCandidateForm({ ...candidateForm, label: e.target.value })} />
        </Field>
        <Field label="说明" htmlFor="candidate-notes">
          <textarea id="candidate-notes" value={candidateForm.notes} onChange={(e) => setCandidateForm({ ...candidateForm, notes: e.target.value })} />
        </Field>
      </Dialog>

      <Dialog
        open={evidenceOpen}
        onClose={() => setEvidenceOpen(false)}
        title="上传验收材料"
        description={`当前候选：${candidate?.label ?? '—'}；同一用途再次上传会生成新版本。`}
        footer={<><Button onClick={() => setEvidenceOpen(false)}>取消</Button><Button variant="primary" pending={pending} onClick={() => void uploadEvidence()}>上传</Button></>}
      >
        {dialogError ? <div className="error-panel" role="alert">{dialogError}</div> : null}
        <Field label="用途" htmlFor="evidence-purpose" required help="例如 product:acceptance-notes、test:test-report、shared:release-notes；同候选同用途不可更改分组。">
          <input id="evidence-purpose" value={evidenceForm.purpose} onChange={(e) => setEvidenceForm({ ...evidenceForm, purpose: e.target.value })} maxLength={80} />
        </Field>
        <Field label="分组" htmlFor="evidence-audience" required help="材料仅支持系统内上传文件并关联当前候选，不支持外部链接/跨批次引用。">
          <select id="evidence-audience" value={evidenceForm.audience} onChange={(e) => setEvidenceForm({ ...evidenceForm, audience: e.target.value as Audience })}>
            <option value="product">产品侧</option>
            <option value="test">测试侧</option>
            <option value="shared">共同材料</option>
          </select>
        </Field>
        <Field label="标题" htmlFor="evidence-title" required><input id="evidence-title" value={evidenceForm.title} maxLength={120} onChange={(e) => setEvidenceForm({ ...evidenceForm, title: e.target.value })} /></Field>
        <Field label="文件" htmlFor="evidence-file" required help={`≤${maxUploadMb} MB；支持 pdf/doc/docx/xls/xlsx/ppt/pptx/png/jpg/jpeg/webp/txt/md/zip。`}>
          <input id="evidence-file" type="file" onChange={(e) => setEvidenceForm({ ...evidenceForm, file: e.target.files?.[0] ?? null })} />
        </Field>
      </Dialog>

      <Dialog
        open={!!approvalDialog}
        onClose={() => setApprovalDialog(null)}
        title={approvalDialog?.mode === 'reject' ? '拒绝审批' : '通过审批'}
        footer={<><Button onClick={() => setApprovalDialog(null)}>取消</Button><Button variant={approvalDialog?.mode === 'reject' ? 'danger' : 'primary'} pending={pending} onClick={() => void doApproval()}>{approvalDialog?.mode === 'reject' ? '确认拒绝' : '确认通过'}</Button></>}
      >
        {dialogError ? <div className="error-panel" role="alert">{dialogError}</div> : null}
        <Field label={approvalDialog?.mode === 'reject' ? '拒绝原因（必填，1–500 字）' : '审批意见（可选）'} htmlFor="approval-comment">
          <textarea id="approval-comment" value={approvalComment} maxLength={500} onChange={(e) => setApprovalComment(e.target.value)} />
        </Field>
      </Dialog>

      <Dialog open={!!historySide} onClose={() => setHistorySide(null)} title={`审批历史 · ${historySide === 'product' ? '产品侧' : '测试侧'}`} width="lg" footer={<Button onClick={() => setHistorySide(null)}>关闭</Button>}>
        {historySide ? (
          <div className="table-wrap">
            <table className="data-table">
              <caption>审批历史（不修改历史记录；候选切换后旧审批仅作追溯）</caption>
              <thead><tr><th scope="col">状态</th><th scope="col">操作人</th><th scope="col">时间</th><th scope="col">候选</th><th scope="col">轮次</th><th scope="col">意见</th></tr></thead>
              <tbody>
                {approvalHistory(db, batch, historySide).map((a) => (
                  <tr key={a.id}>
                    <td>{a.status === 'approved' ? '通过' : a.status === 'rejected' ? '拒绝' : '待处理'}</td>
                    <td>{visible.users.find((u) => u.id === a.actedBy)?.name ?? '—'}</td>
                    <td>{formatDateTime(a.actedAt)}</td>
                    <td>{visible.candidates.find((c) => c.id === a.candidateId)?.label ?? a.candidateId}</td>
                    <td>{a.approvalEpoch}</td>
                    <td>{a.comment ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={!!switchTarget}
        title={phase === 'draft' ? '设为当前候选？' : '切换当前候选？'}
        description={phase === 'draft'
          ? '设置后批次进入审批中，需完成产品与测试双方审批；审批不强制材料下限。'
          : '切换后双方审批将重置，需要重新确认；旧审批保留在历史中。'}
        confirmLabel={phase === 'draft' ? '进入审批中' : '切换候选'}
        pending={pending}
        onCancel={() => setSwitchTarget(null)}
        onConfirm={() => void doSwitch()}
      />

      <ConfirmDialog
        open={confirmOpen}
        title="确认交付？"
        description="确认后批次转为已交付，候选、材料、审批与任务关联全部只读，且不能撤销。"
        confirmLabel="确认交付"
        pending={pending}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => void confirm()}
      >
        <dl className="kv">
          <dt>批次</dt><dd>{batch.name}</dd>
          <dt>项目</dt><dd>{project?.name ?? '—'}</dd>
          <dt>当前候选</dt><dd>{candidate?.label ?? '—'}</dd>
          <dt>材料</dt><dd>{currentEvidence.map((e) => `${e.purpose} v${e.versionNo}`).join('；') || '无'}</dd>
          <dt>产品审批人</dt><dd>{visible.users.find((u) => u.id === batch.productApproverId)?.name ?? '—'}</dd>
          <dt>测试审批人</dt><dd>{visible.users.find((u) => u.id === batch.testApproverId)?.name ?? '—'}</dd>
          <dt>承诺日期</dt><dd>{batch.promiseDate}</dd>
        </dl>
      </ConfirmDialog>
    </div>
  );
}

function EvidenceCard({ evidence, all, userName }: { evidence: Evidence; all: Evidence[]; userName: (id: string) => string }) {
  const latest = [...all].sort((a, b) => b.versionNo - a.versionNo);
  const [fileError, setFileError] = useState('');
  const openStoredFile = async () => {
    setFileError('');
    try {
      let blob: Blob | null = null;
      let fileName = evidence.fileName || 'file';
      if (isServerMode && evidence.url) {
        const res = await fetch(evidence.url, { credentials: 'same-origin' });
        if (!res.ok) {
          if (res.status === 401) setFileError('会话已过期，请重新登录后下载。');
          else if (res.status === 403) setFileError('没有下载该材料的权限。');
          else if (res.status === 404) setFileError('材料不存在或你无权访问。');
          else setFileError('文件下载失败，请稍后重试。');
          return;
        }
        blob = await res.blob();
      } else {
        const stored = await getFile(evidence.id);
        if (!stored) {
          setFileError('本地未找到该文件，请重新上传后再核对。');
          return;
        }
        blob = stored.blob;
        fileName = stored.fileName || fileName;
      }
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch {
      setFileError('文件读取失败，请重试或重新上传。');
    }
  };
  return (
    <article className="evidence-card">
      <div className="evidence-head">
        <div>
          <strong>{evidence.title}</strong>
          <p className="muted small">{evidence.purpose} · {KIND_LABEL[evidence.kind]}</p>
        </div>
        <div className="inline-list">
          {evidence.identicalReupload ? <Badge tone="warning">原样重传</Badge> : null}
          <Badge tone="neutral">指纹 {evidence.contentHash.slice(0, 8)}</Badge>
        </div>
      </div>
      {evidence.kind === 'link' && evidence.url ? <p className="small"><a href={evidence.url} target="_blank" rel="noreferrer noopener">{evidence.url}</a></p> : null}
      {evidence.kind === 'note' && evidence.text ? <p className="small evidence-text">{evidence.text}</p> : null}
      {evidence.kind === 'file' ? (
        <p className="small">
          {evidence.fileName} · {((evidence.size ?? 0) / 1024).toFixed(1)} KB{' '}
          <Button size="sm" variant="ghost" onClick={() => void openStoredFile()}>打开/下载</Button>
          {fileError ? <span className="field-error" role="alert">{fileError}</span> : null}
        </p>
      ) : null}
      <p className="muted small">上传人 {userName(evidence.createdBy)} · {formatDateTime(evidence.createdAt)} · 版本 v{evidence.versionNo}</p>
      {latest.length > 1 ? (
        <details>
          <summary>历史版本（{latest.length}）</summary>
          <ul className="version-list">
            {latest.map((v) => (
              <li key={v.id}>
                v{v.versionNo} · {v.title} · {v.contentHash.slice(0, 8)} {v.identicalReupload ? '· 原样重传' : ''} · {formatDateTime(v.createdAt)}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </article>
  );
}
