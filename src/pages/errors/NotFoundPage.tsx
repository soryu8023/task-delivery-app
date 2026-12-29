import { Link, useLocation } from 'react-router-dom';
import { PageHeader } from '../../components/ui';

export function NotFoundPage() {
  const location = useLocation();
  return (
    <div>
      <PageHeader title="页面不存在" description="链接可能已失效，或地址输入有误。" />
      <div className="empty-state">
        <h2>404</h2>
        <p>没有找到 <code>{location.pathname}</code> 对应的页面。</p>
        <div className="empty-action">
          <Link className="btn btn-primary" to="/tasks">返回全部任务</Link>
          <Link className="btn btn-secondary" to="/projects" style={{ marginLeft: 8 }}>返回项目</Link>
        </div>
      </div>
    </div>
  );
}
