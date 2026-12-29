import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAppState } from '../../store/hooks';
import { asDatabase } from '../../services/projection';
import { canEditList, canEditTask } from '../../domain/permissions';
import { isServiceError, messageOf, type ServiceError } from '../../domain/errors';
import { newId } from '../../domain/ids';
import { formatDateTime, isValidDate } from '../../domain/date';
import { validateTaskInput } from '../../domain/validation';
import type { Priority, Recurrence, Task, TaskFormInput, WorkloadPreview } from '../../domain/types';
import * as api from '../../services/api';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import { setNavigationGuard } from '../../app/navigation';
import { Field, Button, Badge, ConfirmDialog, lockModalLayer, registerModalLayer, useToast } from '../../components/ui';
import { ForbiddenPage } from '../errors/ForbiddenPage';
import { NotFoundPage } from '../errors/NotFoundPage';

function formFromTask(task: Task): TaskFormInput {
  return {
    title: task.title,
    description: task.description,
    listId: task.listId,
    assigneeId: task.assigneeId,
    dueDate: task.dueDate,
    priority: task.priority,
    tags: [...task.tags],
    estimateHours: task.estimateHours,
    commitmentDate: task.commitmentDate,
    version: task.version,
    recurrence: task.recurrence,
    milestoneId: task.milestoneId,
  };
}

export function TaskEditorPage() {
  const { visible, demoMode } = useAppState();
  const { taskId } = useParams();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { push } = useToast();

  const existing = taskId ? visible?.tasks.find((t) => t.id === taskId) : undefined;
  const defaultList = useMemo(() => {
    if (!visible) return '';
    const requested = searchParams.get('list');
    if (requested) {
      const list = visible.lists.find((l) => l.id === requested);
      if (list && canEditList(asDatabase(visible), visible.actor, list)) return list.id;
    }
    return visible.lists.find((l) => l.scope === 'personal' && l.ownerId === visible.actor.id && l.name === '收件箱')?.id ?? '';
  }, [visible, searchParams]);

  const initialForm = useMemo<TaskFormInput>(() => {
    if (existing) return formFromTask(existing);
    return { title: '', description: '', listId: defaultList, priority: 'medium', tags: [], recurrence: 'none' };
  }, [existing, defaultList]);

  const [form, setForm] = useState<TaskFormInput>(initialForm);
  const [tagDraft, setTagDraft] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [formError, setFormError] = useState('');
  const [demoFault, setDemoFault] = useState(false);
  const [pending, setPending] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [closeConfirm, setCloseConfirm] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [archiveConfirm, setArchiveConfirm] = useState(false);
  const [confirmPending, setConfirmPending] = useState(false);
  const [dependencyId, setDependencyId] = useState('');
  const [depPending, setDepPending] = useState(false);
  const [workload, setWorkload] = useState<WorkloadPreview | null>(null);
  const [workloadPending, setWorkloadPending] = useState(false);
  const keyRef = useRef<string | null>(null);
  const actionIntent = useSubmitIntent();
  const editorRef = useRef<HTMLElement>(null);
  const closeRef = useRef<() => void>(() => {});
  const dirtyRef = useRef(false);
  const lastFailedRef = useRef(false);
  const initialSnapshot = useRef(JSON.stringify({ form: initialForm }));
  const hasBackground = !!(location.state as { background?: Location } | null)?.background;
  // BrowserRouter 没有 data router 的 useBlocker，这里用同 URL 哨兵条目拦截浏览器后退。
  const backGuardPushedRef = useRef(false);
  const bypassBackGuardRef = useRef(false);

  useEffect(() => {
    const node = editorRef.current;
    const previous = document.activeElement as HTMLElement | null;
    // 编辑器统一 portal 到 body，因此无论背景打开还是深链直达，都可以安全地 inert 外层 AppShell。
    const releaseModal = lockModalLayer({ inertShell: true });
    // 编辑器本身也是模态层：只有它是栈顶时才处理 Esc/Tab，
    // 否则会抢在嵌套的删除/归档/放弃确认 Dialog 之前响应 Esc。
    const layer = registerModalLayer();
    const timer = window.setTimeout(() => {
      const title = node?.querySelector<HTMLElement>('#task-title');
      const first = node?.querySelector<HTMLElement>('input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])');
      (title ?? first ?? node)?.focus();
    }, 0);
    const onKeyDown = (event: KeyboardEvent) => {
      if (!layer.isTop()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (dirtyRef.current) setCloseConfirm(true);
        else closeRef.current();
        return;
      }
      if (event.key !== 'Tab' || !node) return;
      const items = Array.from(
        node.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'),
      ).filter((el) => el.offsetParent !== null);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('keydown', onKeyDown);
      layer.release();
      releaseModal();
      previous?.focus?.();
    };
  }, [hasBackground]);

  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  const projectId = visible?.lists.find((l) => l.id === form.listId)?.projectId;

  useEffect(() => {
    setDirty(JSON.stringify({ form }) !== initialSnapshot.current);
  }, [form]);

  useEffect(() => {
    if (!dirty) {
      setNavigationGuard(null);
      return;
    }
    setNavigationGuard(() => window.confirm('任务表单有未保存的修改，确定离开当前页面吗？'));
    return () => setNavigationGuard(null);
  }, [dirty]);

  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  useEffect(() => {
    if (!dirty) return;
    if (!backGuardPushedRef.current) {
      backGuardPushedRef.current = true;
      window.history.pushState(
        { ...(window.history.state ?? {}), __workplanTaskGuard: true },
        '',
        window.location.href,
      );
    }
    const onPopState = () => {
      if (bypassBackGuardRef.current) return;
      // 后退只弹到同 URL 的哨兵前一条；重新压入哨兵并显示应用内确认。
      window.history.pushState(
        { ...(window.history.state ?? {}), __workplanTaskGuard: true },
        '',
        window.location.href,
      );
      setCloseConfirm(true);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [dirty]);

  useEffect(() => {
    if (!visible || !form.assigneeId || !form.dueDate || !isValidDate(form.dueDate)) {
      setWorkload(null);
      return;
    }
    let cancelled = false;
    setWorkloadPending(true);
    const timer = window.setTimeout(() => {
      void api
        .previewWorkload({
          assigneeId: form.assigneeId as string,
          date: form.dueDate as string,
          estimateHours: form.estimateHours,
          projectId,
          excludeTaskId: taskId,
        })
        .then((result) => {
          if (cancelled) return;
          setWorkload('visible' in result && result.visible ? result as WorkloadPreview : null);
        })
        .catch(() => { if (!cancelled) setWorkload(null); })
        .finally(() => { if (!cancelled) setWorkloadPending(false); });
    }, 320);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [visible, form.assigneeId, form.dueDate, form.estimateHours, projectId, taskId]);

  if (!visible) return null;
  const db = asDatabase(visible);
  const project = visible.projects.find((p) => p.id === projectId);
  const milestoneOptions = visible.milestones.filter((m) => m.projectId === projectId);
  const assigneeOptions = project
    ? visible.users.filter((u) => project.memberIds.includes(u.id) || project.ownerId === u.id)
    : visible.users;
  const batchNames = existing ? visible.batches.filter((b) => b.taskIds.includes(existing.id)).map((b) => b.name) : [];
  const canEdit = !existing || canEditTask(db, visible.actor, existing);
  const archived = existing?.status === 'archived';
  const readOnly = !canEdit || archived;

  if (taskId && !existing) {
    return api.entityExists('task', taskId) ? <ForbiddenPage /> : <NotFoundPage />;
  }

  const update = <K extends keyof TaskFormInput>(key: K, value: TaskFormInput[K]) => {
    setForm((prev) => {
      const next = { ...prev, [key]: value };
      if (key === 'listId') {
        const nextList = visible.lists.find((l) => l.id === value);
        if (!nextList?.projectId || nextList.projectId !== projectId) next.milestoneId = undefined;
      }
      return next;
    });
    if (lastFailedRef.current) {
      keyRef.current = null;
      lastFailedRef.current = false;
    }
  };

  const validate = (): Record<string, string> => {
    const errs = validateTaskInput(db, visible.actor, form, existing);
    setErrors(errs);
    return errs;
  };

  const touch = (field: string) => {
    setTouched((prev) => new Set(prev).add(field));
    validate();
  };

  const addTag = () => {
    const raw = tagDraft.trim();
    if (!raw) return;
    const parts = raw.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
    update('tags', [...new Set([...form.tags, ...parts])].slice(0, 10));
    setTagDraft('');
  };

  const removeTag = (tag: string) => update('tags', form.tags.filter((t) => t !== tag));

  const submit = async () => {
    setFormError('');
    const errs = validate();
    setTouched(new Set(['title', 'description', 'listId', 'assigneeId', 'dueDate', 'priority', 'tags', 'estimateHours', 'commitmentDate', 'recurrence', 'milestoneId']));
    if (Object.keys(errs).length > 0) {
      setFormError('请修正标红的字段后再保存');
      return;
    }
    setPending(true);
    try {
      const payload = { ...form, title: form.title.trim(), description: form.description.trim(), tags: form.tags };
      if (!keyRef.current) keyRef.current = newId('idem');
      if (existing) {
        await api.updateTask(existing.id, payload, keyRef.current);
      } else {
        await api.createTask(payload, keyRef.current);
      }
      keyRef.current = null;
      lastFailedRef.current = false;
      setDirty(false);
      setNavigationGuard(null);
      push(existing ? '任务已保存' : '任务已创建', 'success');
      closeEditor(false);
    } catch (error) {
      lastFailedRef.current = true;
      if (isServiceError(error)) {
        const serviceError = error as ServiceError;
        if (serviceError.fieldErrors) setErrors((prev) => ({ ...prev, ...serviceError.fieldErrors }));
        setFormError(serviceError.message);
        setDemoFault(demoMode && serviceError.message.includes('演示故障注入'));
      } else {
        setFormError(messageOf(error));
      }
    } finally {
      setPending(false);
    }
  };

  const retry = () => void submit();

  const clearDemoFaultAndRetry = () => {
    api.setDemoFlag('failAlways', false);
    api.setDemoFlag('failNext', false);
    setDemoFault(false);
    void submit();
  };

  const closeEditor = (checkDirty = true) => {
    if (checkDirty && dirty) {
      setCloseConfirm(true);
      return;
    }
    setNavigationGuard(null);
    setDirty(false);
    // 已保存/明确放弃：允许 popstate 通过，并移除同 URL 哨兵条目。
    bypassBackGuardRef.current = true;
    const background = (location.state as { background?: Location } | null)?.background;
    if (background) {
      if (backGuardPushedRef.current) window.history.go(-2);
      else navigate(-1);
    } else {
      navigate('/tasks', { replace: true });
    }
  };
  closeRef.current = () => closeEditor(false);

  const archive = async () => {
    if (!existing) return;
    setConfirmPending(true);
    try {
      await api.archiveTask(existing.id, actionIntent.keyFor({ action: 'archive', taskId: existing.id }));
      actionIntent.reset();
      push('任务已归档', 'success');
      closeEditor(false);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setConfirmPending(false);
      setArchiveConfirm(false);
    }
  };

  const remove = async () => {
    if (!existing) return;
    setConfirmPending(true);
    try {
      await api.deleteTask(existing.id, actionIntent.keyFor({ action: 'delete', taskId: existing.id }));
      actionIntent.reset();
      push('任务已删除', 'success');
      closeEditor(false);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setConfirmPending(false);
      setDeleteConfirm(false);
    }
  };

  const restore = async () => {
    if (!existing) return;
    setConfirmPending(true);
    try {
      await api.restoreTask(existing.id, actionIntent.keyFor({ action: 'restore', taskId: existing.id }));
      actionIntent.reset();
      push('任务已恢复', 'success');
      closeEditor(false);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setConfirmPending(false);
    }
  };

  const reopen = async () => {
    if (!existing) return;
    setConfirmPending(true);
    try {
      await api.reopenTask(existing.id, actionIntent.keyFor({ action: 'reopen', taskId: existing.id }));
      actionIntent.reset();
      push('任务已恢复为未完成', 'success');
      closeEditor(false);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setConfirmPending(false);
    }
  };

  const addDependency = async () => {
    if (!existing || !dependencyId) return;
    setDepPending(true);
    try {
      await api.addDependency(
        dependencyId,
        existing.id,
        actionIntent.keyFor({ action: 'addDependency', predecessorId: dependencyId, successorId: existing.id }),
      );
      actionIntent.reset();
      push('已添加前置任务', 'success');
      setDependencyId('');
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setDepPending(false);
    }
  };

  const removeDependency = async (depId: string) => {
    setDepPending(true);
    try {
      await api.removeDependency(depId, actionIntent.keyFor({ action: 'removeDependency', dependencyId: depId }));
      actionIntent.reset();
      push('已解除依赖', 'success');
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setDepPending(false);
    }
  };

  const submitDisabled = pending || readOnly;
  const predecessors = existing ? visible.dependencies.filter((d) => d.successorId === existing.id) : [];
  const successors = existing ? visible.dependencies.filter((d) => d.predecessorId === existing.id) : [];
  const dependencyCandidates = existing
    ? visible.tasks.filter((t) => t.status !== 'archived' && t.id !== existing.id && !predecessors.some((d) => d.predecessorId === t.id))
    : [];

  return createPortal(
    <div className="editor-layer">
      <button type="button" className="editor-backdrop" aria-label="关闭任务编辑" onClick={() => closeEditor()} />
      <section ref={editorRef} className="task-editor" role="dialog" aria-modal="true" aria-labelledby="editor-title" tabIndex={-1}>
        <header className="editor-head">
          <div>
            <p className="muted small">{existing ? '任务详情与编辑' : '新建任务'}</p>
            <h1 id="editor-title">{existing ? existing.title : '新建任务'}</h1>
            <div className="inline-list" style={{ marginTop: 6 }}>
              {existing ? <Badge tone={existing.status === 'done' ? 'success' : archived ? 'neutral' : 'primary'}>{archived ? '已归档' : existing.status === 'done' ? '已完成' : '进行中'}</Badge> : null}
              {batchNames.map((name) => <Badge key={name} tone="primary">交付：{name}</Badge>)}
              {project ? <Badge>{project.name}</Badge> : null}
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={() => closeEditor()} aria-label="关闭">×</button>
        </header>

        <div className="editor-body">
          {readOnly ? (
            <div className={`notice ${archived ? '' : 'notice-warning'}`}>
              {archived ? '归档任务只读；可恢复或删除。' : '当前身份没有编辑该任务的权限。'}
            </div>
          ) : null}
          {formError ? (
            <div className="error-panel" role="alert">
              <strong>{formError}</strong>
              <div className="inline-list">
                <Button size="sm" onClick={retry} pending={pending}>重试保存</Button>
                {demoMode && demoFault ? <Button size="sm" variant="ghost" onClick={clearDemoFaultAndRetry}>关闭演示故障并重试</Button> : null}
              </div>
            </div>
          ) : null}

          <form
            onSubmit={(event) => { event.preventDefault(); void submit(); }}
            noValidate
            aria-label={existing ? '编辑任务' : '新建任务'}
          >
            <fieldset className="editor-fieldset" disabled={readOnly}>
              <legend>基本信息</legend>
              <Field label="标题" htmlFor="task-title" required error={touched.has('title') ? errors.title : undefined}>
                <input
                  id="task-title"
                  value={form.title}
                  maxLength={120}
                  aria-invalid={touched.has('title') && !!errors.title}
                  aria-describedby={touched.has('title') && errors.title ? 'task-title-error' : undefined}
                  onChange={(e) => update('title', e.target.value)}
                  onBlur={() => touch('title')}
                />
              </Field>
              <Field label="描述" htmlFor="task-description" error={touched.has('description') ? errors.description : undefined} help={`${form.description.length}/2000`}>
                <textarea id="task-description" value={form.description} maxLength={2000} onChange={(e) => update('description', e.target.value)} onBlur={() => touch('description')} />
              </Field>
              <div className="field-row">
                <Field label="清单" htmlFor="task-list" required error={touched.has('listId') ? errors.listId : undefined}>
                  <select id="task-list" value={form.listId} onChange={(e) => update('listId', e.target.value)} onBlur={() => touch('listId')}>
                    <option value="">请选择清单</option>
                    {visible.lists.filter((l) => !l.deleted).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                  </select>
                </Field>
                <Field label="负责人" htmlFor="task-assignee" error={touched.has('assigneeId') ? errors.assigneeId : undefined} help="项目任务只能选择项目成员。">
                  <select id="task-assignee" value={form.assigneeId ?? ''} onChange={(e) => update('assigneeId', e.target.value || undefined)} onBlur={() => touch('assigneeId')}>
                    <option value="">未分配</option>
                    {assigneeOptions.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </Field>
              </div>
              <div className="field-row">
                <Field label="截止日期" htmlFor="task-due" error={touched.has('dueDate') ? errors.dueDate : undefined} help="允许过去日期以表达逾期。">
                  <input id="task-due" type="date" value={form.dueDate ?? ''} onChange={(e) => update('dueDate', e.target.value || undefined)} onBlur={() => touch('dueDate')} />
                </Field>
                <Field label="承诺日期" htmlFor="task-commitment" error={touched.has('commitmentDate') ? errors.commitmentDate : undefined}>
                  <input id="task-commitment" type="date" value={form.commitmentDate ?? ''} onChange={(e) => update('commitmentDate', e.target.value || undefined)} onBlur={() => touch('commitmentDate')} />
                </Field>
              </div>
              {form.commitmentDate && form.dueDate && form.commitmentDate > form.dueDate ? (
                <p className="notice notice-warning">承诺晚于截止，不会阻止保存，但请确认排期。</p>
              ) : null}
              <div className="field-row">
                <Field label="优先级" htmlFor="task-priority" error={errors.priority}>
                  <select id="task-priority" value={form.priority} onChange={(e) => update('priority', e.target.value as Priority)}>
                    <option value="high">高</option>
                    <option value="medium">中</option>
                    <option value="low">低</option>
                  </select>
                </Field>
                <Field label="估算工时" htmlFor="task-estimate" error={touched.has('estimateHours') ? errors.estimateHours : undefined} help="0.5–24 小时，步长 0.5；留空表示未估算。">
                  <input
                    id="task-estimate"
                    type="number"
                    min={0.5}
                    max={24}
                    step={0.5}
                    value={form.estimateHours ?? ''}
                    onChange={(e) => update('estimateHours', e.target.value ? Number(e.target.value) : undefined)}
                    onBlur={() => touch('estimateHours')}
                  />
                </Field>
              </div>
              <div className="field-row">
                <Field label="重复" htmlFor="task-recurrence" error={errors.recurrence} help="重复任务必须设置截止日期。">
                  <select id="task-recurrence" value={form.recurrence} onChange={(e) => update('recurrence', e.target.value as Recurrence)}>
                    <option value="none">不重复</option>
                    <option value="daily">每日</option>
                    <option value="weekly">每周</option>
                  </select>
                </Field>
                <Field label="里程碑" htmlFor="task-milestone" error={touched.has('milestoneId') ? errors.milestoneId : undefined} help={projectId ? undefined : '个人清单任务没有里程碑。'}>
                  <select id="task-milestone" value={form.milestoneId ?? ''} disabled={!projectId} onChange={(e) => update('milestoneId', e.target.value || undefined)} onBlur={() => touch('milestoneId')}>
                    <option value="">不关联</option>
                    {milestoneOptions.map((m) => <option key={m.id} value={m.id}>{m.name}（{m.date}）</option>)}
                  </select>
                </Field>
              </div>
              <Field label="标签" htmlFor="task-tags" error={touched.has('tags') ? errors.tags : undefined} help="最多 10 个，每个 1–20 字符；输入后按 Enter 添加。">
                <div className="tag-input">
                  <div className="inline-list">
                    {form.tags.map((tag) => (
                      <span className="chip" key={tag}>{tag}<button type="button" onClick={() => removeTag(tag)} aria-label={`移除标签 ${tag}`}>×</button></span>
                    ))}
                  </div>
                  <input
                    id="task-tags"
                    value={tagDraft}
                    aria-invalid={touched.has('tags') && !!errors.tags ? true : undefined}
                    aria-describedby={touched.has('tags') && errors.tags ? 'task-tags-help task-tags-error' : 'task-tags-help'}
                    onChange={(e) => setTagDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addTag(); }
                    }}
                    onBlur={() => { addTag(); touch('tags'); }}
                    placeholder="输入标签后回车"
                  />
                </div>
              </Field>
            </fieldset>

            {existing ? (
              <section className="editor-section" aria-labelledby="deps-title">
                <h2 id="deps-title">依赖</h2>
                <p className="muted small">前置任务延期时，本任务会在计划页与风险报告中标记受影响；不会自动修改日期。</p>
                {predecessors.length === 0 ? <p className="muted small">暂无前置任务。</p> : (
                  <ul className="dependency-list">
                    {predecessors.map((dep) => {
                      const pred = dep.predecessorId ? visible.tasks.find((t) => t.id === dep.predecessorId) : undefined;
                      return (
                        <li key={dep.id}>
                          <span>
                            {dep.hidden ? '其他项目依赖' : pred?.title ?? '未知任务'}
                            {dep.delayed ? <Badge tone="danger">已延期 {dep.delayDays} 天</Badge> : <Badge tone="success">正常</Badge>}
                          </span>
                          {!dep.hidden && canEdit && !archived ? <Button size="sm" variant="ghost" onClick={() => void removeDependency(dep.id)} disabled={depPending}>解除</Button> : null}
                        </li>
                      );
                    })}
                  </ul>
                )}
                {successors.length > 0 ? (
                  <>
                    <h3 className="small-title">后继任务</h3>
                    <ul className="dependency-list">
                      {successors.map((dep) => {
                        const succ = visible.tasks.find((t) => t.id === dep.successorId);
                        return <li key={dep.id}><span>{succ?.title ?? '未知任务'}</span></li>;
                      })}
                    </ul>
                  </>
                ) : null}
                {canEdit && !archived ? (
                  <div className="inline-list dependency-add">
                    <label className="sr-only" htmlFor="dep-select">选择前置任务</label>
                    <select id="dep-select" value={dependencyId} onChange={(e) => setDependencyId(e.target.value)}>
                      <option value="">选择前置任务</option>
                      {dependencyCandidates.map((t) => {
                        const sourceProject = visible.projects.find((p) => p.id === t.projectId);
                        return <option key={t.id} value={t.id}>{sourceProject ? `${sourceProject.name} / ` : '个人 / '}{t.title}</option>;
                      })}
                    </select>
                    <Button size="sm" onClick={() => void addDependency()} disabled={!dependencyId} pending={depPending}>添加前置</Button>
                  </div>
                ) : null}
              </section>
            ) : null}

            <section className="editor-section" aria-labelledby="workload-title">
              <h2 id="workload-title">工时预览</h2>
              <p className="muted small">按“该负责人当天截止任务的估算”计算；只提示，不阻断保存。</p>
              {!form.assigneeId || !form.dueDate ? <p className="muted small">选择负责人和截止日期后显示。</p> : workloadPending ? <p className="muted small">正在计算…</p> : workload ? (
                <div className="workload-preview">
                  <div className={`notice ${workload.personalOver ? 'notice-danger' : ''}`}>
                    <strong>个人当天总工时{workload.personalOver ? '超额' : ''}</strong>
                    <div>已排 {workload.personalHours.toFixed(1)}h / 容量 {workload.personalCapacity.toFixed(1)}h{workload.personalOver ? ` / 超额 ${(workload.personalHours - workload.personalCapacity).toFixed(1)}h` : ''}</div>
                  </div>
                  {workload.projectId ? (
                    <div className={`notice ${workload.projectOver ? 'notice-danger' : ''}`}>
                      <strong>{workload.projectName ?? '项目'}单项目工时{workload.projectOver ? '超额' : ''}</strong>
                      <div>已排 {workload.projectHours.toFixed(1)}h / 容量 {workload.projectCapacity.toFixed(1)}h{workload.projectOver ? ` / 超额 ${(workload.projectHours - workload.projectCapacity).toFixed(1)}h` : ''}</div>
                    </div>
                  ) : <p className="muted small">个人清单任务没有单项目工时口径。</p>}
                </div>
              ) : <p className="muted small">当前身份无权查看该负责人工时。</p>}
            </section>

            {existing ? (
              <section className="editor-section" aria-labelledby="activity-title">
                <h2 id="activity-title">活动信息</h2>
                <dl className="kv">
                  <dt>创建时间</dt><dd>{formatDateTime(existing.createdAt)}</dd>
                  <dt>更新时间</dt><dd>{formatDateTime(existing.updatedAt)}</dd>
                  <dt>完成时间</dt><dd>{formatDateTime(existing.completedAt)}</dd>
                  <dt>归档时间</dt><dd>{formatDateTime(existing.archivedAt)}</dd>
                </dl>
              </section>
            ) : null}

            <div className="editor-actions">
              {archived ? (
                <>
                  <Button onClick={() => void restore()} pending={confirmPending}>恢复任务</Button>
                  <Button variant="danger" onClick={() => setDeleteConfirm(true)}>删除</Button>
                </>
              ) : existing && canEdit ? (
                <>
                  {existing.status === 'done' ? (
                    <Button onClick={() => void reopen()} pending={confirmPending}>恢复为未完成</Button>
                  ) : null}
                  <Button onClick={() => setArchiveConfirm(true)}>归档</Button>
                  <Button variant="danger" onClick={() => setDeleteConfirm(true)}>删除</Button>
                </>
              ) : null}
            </div>
          </form>
        </div>

        <footer className="editor-footer">
          <Button onClick={() => closeEditor()}>取消</Button>
          {readOnly ? null : (
            <Button variant="primary" pending={pending} disabled={submitDisabled} onClick={() => void submit()}>
              {existing ? '保存修改' : '创建任务'}
            </Button>
          )}
        </footer>
      </section>

      <ConfirmDialog
        open={closeConfirm}
        title="放弃未保存的修改？"
        description="关闭后本次填写的内容不会保留。"
        confirmLabel="放弃并关闭"
        danger
        onCancel={() => setCloseConfirm(false)}
        onConfirm={() => { setCloseConfirm(false); closeEditor(false); }}
      />
      <ConfirmDialog
        open={archiveConfirm}
        title="归档任务？"
        description="归档后任务只读，会从全部任务、今天、逾期和工时中移除，可在归档页恢复。"
        confirmLabel="归档"
        pending={confirmPending}
        onCancel={() => setArchiveConfirm(false)}
        onConfirm={() => void archive()}
      />
      <ConfirmDialog
        open={deleteConfirm}
        title="删除任务？"
        description="永久删除并解除依赖与里程碑关联；关联交付批次的任务会被服务层拒绝。"
        confirmLabel="永久删除"
        danger
        pending={confirmPending}
        onCancel={() => setDeleteConfirm(false)}
        onConfirm={() => void remove()}
      />
    </div>,
    document.body,
  );
}
