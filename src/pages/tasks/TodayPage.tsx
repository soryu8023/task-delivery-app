import { useLocation, useNavigate } from 'react-router-dom';
import { useAppState } from '../../store/hooks';
import { todayTasks } from '../../domain/filters';
import { TaskTable } from '../../components/task/TaskTable';
import { useTaskMutations } from '../../components/task/useTaskMutations';
import { Button, EmptyState, PageHeader } from '../../components/ui';

export function TodayPage() {
  const { visible, today } = useAppState();
  const location = useLocation();
  const navigate = useNavigate();
  const { pendingId, complete, postpone } = useTaskMutations();
  if (!visible) return null;
  const tasks = todayTasks(visible.tasks, today);
  return (
    <div>
      <PageHeader
        title="今天"
        description={`本地日期 ${today} 到期且未完成的任务。完成后会触发重复任务生成与近七天统计。`}
        meta={<span>{tasks.length} 项到期</span>}
        actions={<Button variant="primary" onClick={() => navigate('/tasks/new', { state: { background: location } })}>新建任务</Button>}
      />
      <TaskTable
        visible={visible}
        today={today}
        tasks={tasks}
        pendingId={pendingId}
        onComplete={complete}
        onPostpone={postpone}
        caption="今天到期任务"
        empty={<EmptyState title="今天没有到期任务" description="可以查看逾期任务，或为后续工作新建任务。" action={<Button onClick={() => navigate('/tasks/overdue')}>查看逾期任务</Button>} />}
      />
    </div>
  );
}
