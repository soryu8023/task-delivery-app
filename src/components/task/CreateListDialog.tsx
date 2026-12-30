import { useEffect, useState } from 'react';
import { useAppState } from '../../store/hooks';
import { canManageProject } from '../../domain/permissions';
import { messageOf } from '../../domain/errors';
import * as api from '../../services/api';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import { Button, Dialog, Field } from '../ui';

export function CreateListDialog({
  open,
  onClose,
  onCreated,
  defaultScope = 'personal',
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (listId: string) => void;
  defaultScope?: 'personal' | 'project';
}) {
  const { visible } = useAppState();
  const [name, setName] = useState('');
  const [scope, setScope] = useState<'personal' | 'project'>(defaultScope);
  const [projectId, setProjectId] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const submitIntent = useSubmitIntent();

  const managedProjects = visible ? visible.projects.filter((p) => canManageProject(visible.actor, p)) : [];

  useEffect(() => {
    if (!open) return;
    setName('');
    setError('');
    setScope(managedProjects.length > 0 && defaultScope === 'project' ? 'project' : 'personal');
    setProjectId(managedProjects[0]?.id ?? '');
    // managedProjects 来自当前可见数据；打开时只初始化一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaultScope]);

  if (!visible) return null;

  const submit = async () => {
    setPending(true);
    setError('');
    try {
      const payload = { name, scope, projectId: scope === 'project' ? projectId : undefined };
      const result = await api.createList(
        payload.name,
        payload.scope,
        payload.projectId,
        submitIntent.keyFor(payload),
      );
      submitIntent.reset();
      onCreated(result.listId);
      onClose();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="新建清单"
      description="个人清单仅自己可见；项目清单由项目负责人/管理员创建，项目成员可以使用。"
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button
            variant="primary"
            pending={pending}
            disabled={!name.trim() || (scope === 'project' && !projectId)}
            onClick={() => void submit()}
          >
            创建清单
          </Button>
        </>
      }
    >
      {error ? <div className="error-panel" role="alert">{error}</div> : null}
      <Field label="清单名称" htmlFor="new-list-name" required help="1–40 个字符，同一范围内不可重名。">
        <input id="new-list-name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="类型" htmlFor="new-list-scope" required>
        <select id="new-list-scope" value={scope} onChange={(e) => setScope(e.target.value as 'personal' | 'project')}>
          <option value="personal">个人清单</option>
          <option value="project" disabled={managedProjects.length === 0}>项目清单</option>
        </select>
      </Field>
      {scope === 'project' ? (
        <Field label="所属项目" htmlFor="new-list-project" required help="仅列出你有管理权限的项目。">
          <select id="new-list-project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">请选择项目</option>
            {managedProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </Field>
      ) : null}
    </Dialog>
  );
}
