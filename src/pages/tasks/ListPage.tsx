import { useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAppState } from '../../store/hooks';
import { asDatabase } from '../../services/projection';
import { canEditList, canManageList } from '../../domain/permissions';
import { sortTasks } from '../../domain/filters';
import { messageOf } from '../../domain/errors';
import * as api from '../../services/api';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import { TaskTable } from '../../components/task/TaskTable';
import { useTaskMutations } from '../../components/task/useTaskMutations';
import { Badge, Button, ConfirmDialog, Dialog, EmptyState, Field, PageHeader, useToast } from '../../components/ui';
import { ForbiddenPage } from '../errors/ForbiddenPage';
import { NotFoundPage } from '../errors/NotFoundPage';

export function ListPage({ mode }: { mode: 'inbox' | 'custom' }) {
  const { visible, today } = useAppState();
  const { listId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { push } = useToast();
  const { pendingId, complete, postpone } = useTaskMutations();
  const [status, setStatus] = useState<'todo' | 'done' | 'all'>('todo');
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [name, setName] = useState('');
  const [targetList, setTargetList] = useState('');
  const [pending, setPending] = useState(false);
  const intent = useSubmitIntent();

  if (!visible) return null;
  const list = mode === 'inbox'
    ? visible.lists.find((l) => l.scope === 'personal' && l.ownerId === visible.actor.id && l.name === '收件箱')
    : visible.lists.find((l) => l.id === listId);

  if (!list) {
    const exists = mode === 'custom' && listId ? api.entityExists('list', listId) : false;
    return exists ? <ForbiddenPage /> : <NotFoundPage />;
  }

  const db = asDatabase(visible);
  const editable = canEditList(db, visible.actor, list);
  const canManage = canManageList(db, visible.actor, list);
  const isInbox = list.scope === 'personal' && list.name === '收件箱';
  // 归档任务只在 /archive 展示，“全部”仅表示进行中 + 已完成。
  const listTasks = visible.tasks.filter((t) => t.listId === list.id);
  const allTasks = listTasks.filter((t) => t.status !== 'archived');
  const filtered = sortTasks(
    allTasks.filter((t) => status === 'all' ? true : t.status === status),
    'due-asc',
  );
  const openCount = allTasks.filter((t) => t.status === 'todo').length;
  const otherLists = visible.lists.filter((l) => l.id !== list.id && canEditList(db, visible.actor, l));

  const rename = async () => {
    setPending(true);
    try {
      await api.renameList(list.id, name, intent.keyFor({ action: 'rename', listId: list.id, name }));
      intent.reset();
      push('清单已重命名', 'success');
      setRenameOpen(false);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setPending(false);
    }
  };

  const remove = async () => {
    setPending(true);
    try {
      const result = await api.deleteList(
        list.id,
        targetList || undefined,
        intent.keyFor({ action: 'delete', listId: list.id, targetList: targetList || undefined }),
      );
      intent.reset();
      push(result.moved ? `清单已删除，迁移 ${result.moved} 个任务` : '清单已删除', 'success');
      setDeleteOpen(false);
      navigate('/tasks');
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setPending(false);
    }
  };

  return (
    <div>
      <PageHeader
        title={list.name}
        description={isInbox ? '固定的个人收件箱，不可重命名或删除，可作为任务迁移目标。' : list.scope === 'project' ? '项目清单；任务归属由清单决定。' : '个人自建清单。'}
        meta={<span>{openCount} 项未完成 · 共 {allTasks.length} 项</span>}
        actions={
          <>
            {!isInbox && canManage ? (
              <>
                <Button onClick={() => { setName(list.name); setRenameOpen(true); }}>重命名</Button>
                <Button variant="danger" onClick={() => { setTargetList(''); setDeleteOpen(true); }}>删除清单</Button>
              </>
            ) : null}
            {editable ? (
              <Button variant="primary" onClick={() => navigate(`/tasks/new?list=${list.id}`, { state: { background: location } })}>新建任务</Button>
            ) : null}
          </>
        }
      />

      <div className="toolbar">
        <div className="segmented" role="group" aria-label="任务状态">
          {(['todo', 'done', 'all'] as const).map((s) => (
            <button key={s} type="button" className={status === s ? 'is-active' : ''} aria-pressed={status === s} onClick={() => setStatus(s)}>
              {s === 'todo' ? '进行中' : s === 'done' ? '已完成' : '全部'}
            </button>
          ))}
        </div>
        <Badge tone={openCount ? 'primary' : 'neutral'}>未完成 {openCount}</Badge>
      </div>

      <TaskTable
        visible={visible}
        today={today}
        tasks={filtered}
        showList={false}
        showProject={list.scope === 'project'}
        pendingId={pendingId}
        onComplete={complete}
        onPostpone={postpone}
        caption={`${list.name}的任务`}
        empty={
          <EmptyState
            title={status === 'done' ? '还没有已完成任务' : '这个清单还没有任务'}
            description={editable ? '新建任务时会默认选择当前清单。' : '你可以查看，但没有编辑权限。'}
            action={editable ? <Button onClick={() => navigate(`/tasks/new?list=${list.id}`, { state: { background: location } })}>新建任务</Button> : undefined}
          />
        }
      />

      <Dialog
        open={renameOpen}
        onClose={() => setRenameOpen(false)}
        title="重命名清单"
        footer={<><Button onClick={() => setRenameOpen(false)}>取消</Button><Button variant="primary" pending={pending} onClick={() => void rename()} disabled={!name.trim()}>保存</Button></>}
      >
        <Field label="清单名称" htmlFor="list-name" help="1–40 个字符，同一范围内不可重名。">
          <input id="list-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
        </Field>
      </Dialog>

      <ConfirmDialog
        open={deleteOpen}
        title={`删除清单「${list.name}」？`}
        description={listTasks.length ? '清单非空，删除前必须选择迁移目标；任务会整体迁移，不会丢失。' : '清单为空，删除后不可恢复。'}
        confirmLabel="删除清单"
        danger
        pending={pending}
        onCancel={() => setDeleteOpen(false)}
        onConfirm={() => void remove()}
      >
        {listTasks.length ? (
          <Field label="迁移目标清单" htmlFor="delete-target" required help="包含带交付批次任务时，只能迁移到同项目清单。">
            <select id="delete-target" value={targetList} onChange={(e) => setTargetList(e.target.value)}>
              <option value="">请选择目标清单</option>
              {otherLists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </Field>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
