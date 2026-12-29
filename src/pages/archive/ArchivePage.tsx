import { useMemo, useState } from 'react';
import { useAppState } from '../../store/hooks';
import { sortTasks } from '../../domain/filters';
import { messageOf } from '../../domain/errors';
import type { Task } from '../../domain/types';
import * as api from '../../services/api';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import { TaskTable } from '../../components/task/TaskTable';
import { Button, ConfirmDialog, EmptyState, PageHeader, useToast } from '../../components/ui';

export function ArchivePage() {
  const { visible, today } = useAppState();
  const { push } = useToast();
  const [search, setSearch] = useState('');
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ type: 'delete'; task: Task } | null>(null);
  const [confirmPending, setConfirmPending] = useState(false);
  const intent = useSubmitIntent();

  const archived = useMemo(() => {
    if (!visible) return [];
    const q = search.trim().toLowerCase();
    return sortTasks(
      visible.tasks.filter((t) => t.status === 'archived' && (!q || t.title.toLowerCase().includes(q) || t.description.toLowerCase().includes(q) || t.tags.some((tag) => tag.toLowerCase().includes(q)))),
      'due-asc',
    );
  }, [visible, search]);

  if (!visible) return null;

  const restore = async (task: Task) => {
    setPendingId(task.id);
    try {
      await api.restoreTask(task.id, intent.keyFor({ action: 'restore', taskId: task.id }));
      intent.reset();
      push('任务已恢复', 'success');
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setPendingId(null);
    }
  };

  const remove = async () => {
    if (!confirm) return;
    setConfirmPending(true);
    try {
      await api.deleteTask(confirm.task.id, intent.keyFor({ action: 'delete', taskId: confirm.task.id }));
      intent.reset();
      push('任务已删除', 'success');
      setConfirm(null);
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setConfirmPending(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="归档"
        description="归档任务只读，可恢复到原状态（未完成/已完成）或永久删除。归档不抹除完成时间，窗口内完成的归档任务仍计入近七天统计。"
        meta={<span>{archived.length} 项归档</span>}
      />
      <div className="toolbar">
        <div className="search-field">
          <label className="sr-only" htmlFor="archive-search">搜索归档任务</label>
          <input id="archive-search" type="search" placeholder="搜索标题、描述、标签" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <span className="muted small">共 {archived.length} 项</span>
      </div>
      <TaskTable
        visible={visible}
        today={today}
        tasks={archived}
        pendingId={pendingId}
        caption="归档任务"
        renderExtraActions={(task) => (
          <>
            <Button size="sm" variant="ghost" pending={pendingId === task.id} onClick={() => void restore(task)}>恢复</Button>
            <Button size="sm" variant="ghost" className="text-danger" onClick={() => setConfirm({ type: 'delete', task })}>删除</Button>
          </>
        )}
        empty={<EmptyState title={search ? '没有匹配的归档任务' : '归档里还没有任务'} description={search ? '换一个关键词试试。' : '归档任务会出现在这里，可随时恢复。'} action={search ? <Button onClick={() => setSearch('')}>清除搜索</Button> : undefined} />}
      />
      <ConfirmDialog
        open={!!confirm}
        title="永久删除归档任务？"
        description={`将删除「${confirm?.task.title ?? ''}」并解除依赖与里程碑关联；关联交付批次的任务会被拒绝。`}
        confirmLabel="永久删除"
        danger
        pending={confirmPending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
