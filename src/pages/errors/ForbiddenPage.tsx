import { Link } from 'react-router-dom';
import { PageHeader } from '../../components/ui';

export function ForbiddenPage() {
  return (
    <div>
      <PageHeader title="无权访问" description="该页面不存在，或当前身份没有访问权限。本页面不会展示项目名、任务、成员、材料等数据。" />
      <div className="empty-state">
        <h2>访问被拒绝</h2>
        <p>请返回全部任务继续操作，或联系项目负责人/系统管理员获取权限。</p>
        <div className="empty-action">
          <Link className="btn btn-primary" to="/tasks">返回全部任务</Link>
          <Link className="btn btn-secondary" to="/projects" style={{ marginLeft: 8 }}>查看可访问项目</Link>
        </div>
      </div>
      <p className="muted small" style={{ marginTop: 12 }}>
        如果你认为这是误判，请联系项目负责人或系统管理员，确认你的账号权限与项目成员关系。
      </p>
    </div>
  );
}
