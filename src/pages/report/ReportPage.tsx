import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAppState } from '../../store/hooks';
import { asDatabase } from '../../services/projection';
import { reportAsOf, reportStatus } from '../../domain/risk';
import { formatDateTime } from '../../domain/date';
import { messageOf } from '../../domain/errors';
import type { RiskReasonCategory } from '../../domain/types';
import * as api from '../../services/api';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import { Badge, Button, PageHeader, Section, useToast } from '../../components/ui';
import { ForbiddenPage } from '../errors/ForbiddenPage';
import { NotFoundPage } from '../errors/NotFoundPage';

function approvalLabel(status: string): string {
  return status === 'approved' ? '已通过' : status === 'rejected' ? '已拒绝' : status === 'invalidated' ? '待重新确认' : '待审批';
}

function batchStatusLabel(status: string): string {
  return status === 'delivered' ? '已交付' : status === 'pending' ? '待审批' : '草稿';
}

const CATEGORY_LABEL: Record<RiskReasonCategory, string> = {
  overdue: '逾期',
  dependency: '依赖影响',
  approval: '审批',
  evidence: '材料',
  promise: '承诺日期',
};

function taskStatusLabel(status: string): string {
  return status === 'done' ? '已完成' : status === 'archived' ? '已归档' : '进行中';
}

export function ReportPage() {
  const { visible, today } = useAppState();
  const { batchId, reportId } = useParams();
  const navigate = useNavigate();
  const { push } = useToast();
  const [pending, setPending] = useState(false);
  const submitIntent = useSubmitIntent();

  const report = visible?.reports.find((r) => r.id === reportId);
  const batch = visible?.batches.find((b) => b.id === batchId);

  if (!visible) return null;
  if (!report || !batch) {
    return reportId && api.entityExists('report', reportId) ? <ForbiddenPage /> : <NotFoundPage />;
  }
  // 报告必须属于 URL 中的批次，避免 A 批次外壳混排 B 批次正文。
  if (report.batchId !== batch.id) return <NotFoundPage />;

  const db = asDatabase(visible);
  const status = reportStatus(db, report, today);
  const caps = visible.batchCaps[batch.id];
  const snapshot = report.snapshot;
  const project = visible.projects.find((p) => p.id === snapshot.projectId);
  // GAP-08 / FR-RSK-13：已交付只读但允许生成；有效报告存在时也允许主动再次生成。
  const canRegenerate = !!caps?.generateReport;
  const snapshotBatchName = snapshot.batchName ?? batch.name;
  const snapshotProjectName = snapshot.projectName ?? project?.name ?? '—';
  const asOf = reportAsOf(report);

  const regenerate = async () => {
    setPending(true);
    try {
      const result = await api.generateRiskReport(batch.id, submitIntent.keyFor({ batchId: batch.id, action: 'report' }));
      submitIntent.reset();
      push('已重新生成风险报告', 'success');
      navigate(`/delivery/${batch.id}/reports/${result.reportId}`);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setPending(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="交付风险报告"
        description={`${snapshotBatchName} · ${snapshotProjectName}`}
        meta={<span>生成于 {formatDateTime(report.generatedAt)} · 数据基准日 {asOf || '—'} · 生成人 {visible.users.find((u) => u.id === report.generatedBy)?.name ?? '—'}</span>}
        actions={<Link className="btn btn-secondary" to={`/delivery/${batch.id}`}>返回批次</Link>}
      />

      <div className={`report-banner ${status.stale ? 'is-stale' : 'is-current'}`} role="status">
        <div>
          <strong>{status.stale ? (report.serverDisposition === 'superseded' || report.supersededBy ? '已被替代' : '已过期') : '当前有效'}</strong>
          <p className="small">{status.stale ? `${status.basedOn.startsWith('基于') ? status.basedOn : `基于 ${status.basedOn}`} 生成；报告正文与快照保持生成时刻内容（数据基准日 ${asOf || '—'}）。` : `生成于 ${formatDateTime(report.generatedAt)}，以 ${asOf || '—'} 为数据基准日，与当前数据一致；可主动再次生成，旧报告保留，数据或日期变化后会自动标记过期。`}</p>
          {status.stale && status.reasons.length ? (
            <details><summary>查看过期原因（{status.reasons.length}）</summary><ul>{status.reasons.map((r) => <li key={r}>{r}</li>)}</ul></details>
          ) : null}
        </div>
        {canRegenerate ? (
          <Button variant="primary" pending={pending} onClick={() => void regenerate()}>重新生成</Button>
        ) : null}
        {!status.stale ? <Badge tone="success">当前报告</Badge> : null}
        {status.stale && !canRegenerate ? <Badge tone="neutral">只读</Badge> : null}
      </div>

      <Section title="报告头">
        <dl className="kv">
          <dt>批次</dt><dd>{snapshotBatchName}</dd>
          <dt>项目</dt><dd>{snapshotProjectName}</dd>
          <dt>生成时间</dt><dd>{formatDateTime(report.generatedAt)}</dd>
          <dt>数据基准日</dt><dd>{asOf || '—'}</dd>
          <dt>生成人</dt><dd>{visible.users.find((u) => u.id === report.generatedBy)?.name ?? '—'}</dd>
          <dt>当前候选（生成时）</dt><dd>{snapshot.candidate.label}</dd>
          <dt>批次状态（生成时）</dt><dd>{batchStatusLabel(snapshot.batchStatus)}</dd>
          <dt>承诺日期（生成时）</dt><dd>{snapshot.promiseDate}</dd>
          <dt>报告依据</dt><dd>{report.content.basedOn ?? snapshot.candidate.label}</dd>
        </dl>
      </Section>

      <Section title="风险原因" description="每条原因均来自任务、排程、材料或审批记录，可回到原始记录核对。">
        {report.content.reasons.length === 0 ? (
          <div className="notice notice-success">未发现风险：生成时刻没有逾期、依赖影响、审批缺失、材料缺失或承诺日期临近。</div>
        ) : (
          <ul className="reason-list">
            {report.content.reasons.map((reason) => (
              <li key={reason.id} className="reason-item">
                <Badge tone={reason.category === 'promise' ? 'warning' : 'danger'}>{CATEGORY_LABEL[reason.category]}</Badge>
                <div>
                  <strong>{reason.title}</strong>
                  <p className="small">{reason.detail}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="受影响任务与日期" description={`日期为生成时刻快照，数据基准日 ${asOf || '—'}；影响天数取该基准日逾期与依赖链路的最大值。`}>
        <div className="table-wrap">
          <table className="data-table">
            <caption>受影响任务与日期</caption>
            <thead><tr><th scope="col">任务</th><th scope="col">负责人</th><th scope="col">截止</th><th scope="col">承诺</th><th scope="col">里程碑</th><th scope="col">影响天数</th><th scope="col">状态</th></tr></thead>
            <tbody>
              {report.content.affected.map((task) => (
                <tr key={task.taskId}>
                  <td>{visible.tasks.some((t) => t.id === task.taskId) ? <Link to={`/tasks/${task.taskId}`}>{task.title}</Link> : task.title}</td>
                  <td>{visible.users.find((u) => u.id === task.assigneeId)?.name ?? '未分配'}</td>
                  <td>{task.dueDate ?? '—'}</td>
                  <td>{task.promiseDate ?? '—'}</td>
                  <td>{task.milestoneName ?? '—'}</td>
                  <td>{task.impactDays > 0 ? <span className="text-danger">{task.impactDays} 天</span> : '—'}</td>
                  <td>{taskStatusLabel(task.status)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="下一步找谁">
        {report.content.contacts.length === 0 ? <p className="muted">无需联系。</p> : (
          <ul className="contact-list">
            {report.content.contacts.map((contact, index) => (
              <li key={`${contact.role}-${contact.userId ?? index}`}>
                <strong>{contact.role}</strong>
                <span>{contact.hidden ? '（无权限查看姓名）' : contact.name}</span>
                <span className="muted small">{contact.action}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="原始记录">
        <ul className="source-list">
          {report.content.sources.map((source) => (
            <li key={`${source.type}-${source.id}-${source.updatedAt}`}>
              <Badge tone="neutral">{source.type === 'task' ? '任务' : source.type === 'milestone' ? '里程碑' : source.type === 'evidence' ? '材料版本' : source.type === 'approval' ? '审批记录' : '批次'}</Badge>
              {source.hidden ? (
                <span>{source.label} · 状态占位（无权限查看标题与详情）</span>
              ) : (
                <>
                  {source.href ? <Link to={source.href}>{source.label}</Link> : <span>{source.label}</span>}
                  <span className="source-id muted small">ID <code>{source.id}</code></span>
                </>
              )}
              <span className="muted small">更新于 {formatDateTime(source.updatedAt)}</span>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="报告依据快照" description="以下内容为生成时刻快照，不随底层数据变化而修改。">
        <div className="snapshot-grid">
          <div className="panel">
            <h3>候选与批次</h3>
            <dl className="kv">
              <dt>候选</dt><dd>{snapshot.candidate.label}（v{snapshot.candidate.versionNo}）</dd>
              <dt>承诺日期</dt><dd>{snapshot.promiseDate}</dd>
              <dt>批次状态</dt><dd>{batchStatusLabel(snapshot.batchStatus)}</dd>
            </dl>
          </div>
          <div className="panel">
            <h3>材料版本</h3>
            {snapshot.evidence.length === 0 ? <p className="muted small">无材料</p> : (
              <ul className="snapshot-list">
                {snapshot.evidence.map((e) => <li key={`${e.purpose}-${e.versionId}`}>{e.purpose} · v{e.versionNo} · {e.contentHash.slice(0, 8)}</li>)}
              </ul>
            )}
          </div>
          <div className="panel">
            <h3>双侧审批</h3>
            <ul className="snapshot-list">
              {snapshot.approvals.map((a) => (
                <li key={a.side}>{a.side === 'product' ? '产品侧' : '测试侧'} · {approvalLabel(a.status)} · {a.actedBy ? (visible.users.find((u) => u.id === a.actedBy)?.name ?? '其他账号') : '—'} · {formatDateTime(a.actedAt)}</li>
              ))}
            </ul>
          </div>
          <div className="panel">
            <h3>任务日期快照</h3>
            <ul className="snapshot-list">
              {snapshot.tasks.map((t) => <li key={t.taskId}>{t.title} · 任务状态 {taskStatusLabel(t.status)} · 截止 {t.dueDate ?? '—'} · 承诺 {t.promiseDate ?? '—'} · 里程碑 {t.milestoneName ?? '无'}（{t.milestoneStatus ?? '无状态'}）</li>)}
            </ul>
          </div>
        </div>
      </Section>
    </div>
  );
}
