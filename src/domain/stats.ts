import type { Task } from './types';
import { formatDate, lastNDates } from './date';

export interface CompletionDay {
  date: string;
  count: number;
}

/** 近 N 天完成统计：窗口内完成的任务，即使之后被归档也计入；删除的任务已不在集合中。 */
export function completionStats(tasks: Task[], today: string, days = 7): CompletionDay[] {
  return lastNDates(today, days).map((date) => ({
    date,
    count: tasks.filter(
      (task) => (task.status === 'done' || task.status === 'archived') &&
        !!task.completedAt &&
        formatDate(new Date(task.completedAt)) === date,
    ).length,
  }));
}
