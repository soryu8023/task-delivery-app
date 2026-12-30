import { useLocation, useNavigate } from 'react-router-dom';
import { useAppState } from '../../store/hooks';
import { overdueTasks } from '../../domain/filters';
import { TaskTable } from '../../components/task/TaskTable';
import { useTaskMutations } from '../../components/task/useTaskMutations';
import { Button, EmptyState, PageHeader } from '../../components/ui';

export function OverduePage() {
  const { visible, today } = useAppState();
  const location = useLocation();
  const navigate = useNavigate();
  const { pendingId, complete, postpone } = useTaskMutations();
  if (!visible) return null;
  const tasks = overdueTasks(visible.tasks, today);
  return (
    <div>
      <PageHeader
        title="逾期"
        description="截止日期早于本地今天且未完成的任务；可快捷完成或设为“明天再提醒”；提醒只影响今天视图，不修改截止日期。"
        meta={<span>{tasks.length} 项逾期</span>}
        actions={<Button variant="primary" onClick={() => navigate('/tasks/new', { state: { background: location } })}>新建任务</Button>}
      />
      <TaskTable
        visible={visible}
        today={today}
        tasks={tasks}
        pendingId={pendingId}
        onComplete={complete}
        onPostpone={postpone}
        caption="逾期任务"
        empty={<EmptyState title="没有逾期任务" description="当前所有进行中任务都在截止日期内。" action={<Button onClick={() => navigate('/tasks/today')}>查看今天任务</Button>} />}
      />
    </div>
  );
}
