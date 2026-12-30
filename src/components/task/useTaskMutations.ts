import { useState } from 'react';
import type { Task } from '../../domain/types';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import { messageOf } from '../../domain/errors';
import * as api from '../../services/api';
import { useToast } from '../ui';

export function useTaskMutations() {
  const [pendingId, setPendingId] = useState<string | null>(null);
  const { push } = useToast();
  const intent = useSubmitIntent();

  const complete = async (task: Task) => {
    setPendingId(task.id);
    try {
      const result = await api.completeTask(task.id, intent.keyFor({ action: 'complete', taskId: task.id }));
      intent.reset();
      push(result.generatedTaskId ? '任务已完成，并生成下一期重复任务' : '任务已完成', 'success');
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setPendingId(null);
    }
  };

  const postpone = async (task: Task) => {
    setPendingId(task.id);
    try {
      await api.postponeTask(task.id, intent.keyFor({ action: 'postpone', taskId: task.id }));
      intent.reset();
      push('已设为明天再提醒（截止日期不变）', 'success');
    } catch (error) {
      push(messageOf(error), 'error');
    } finally {
      setPendingId(null);
    }
  };

  return { pendingId, complete, postpone };
}
