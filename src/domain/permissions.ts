import type {
  ApprovalSide,
  BatchCapabilities,
  Database,
  DeliveryBatch,
  Project,
  ProjectCapabilities,
  Task,
  TaskList,
  User,
} from './types';

export function isAdmin(user: User): boolean {
  return user.roles.includes('admin');
}

export function isProjectMember(user: User, project: Project): boolean {
  return project.ownerId === user.id || project.memberIds.includes(user.id);
}

export function isBatchApprover(user: User, batch: DeliveryBatch): boolean {
  return batch.productApproverId === user.id || batch.testApproverId === user.id;
}

export function canViewProject(db: Database, user: User, project: Project): boolean {
  if (isAdmin(user)) return true;
  if (isProjectMember(user, project)) return true;
  return db.batches.some((b) => b.projectId === project.id && isBatchApprover(user, b));
}

export function canViewProjectId(db: Database, user: User, projectId: string): boolean {
  const project = db.projects.find((p) => p.id === projectId);
  return !!project && canViewProject(db, user, project);
}

export function canEditTasks(_db: Database, user: User, project: Project | undefined): boolean {
  if (isAdmin(user)) return true;
  if (!project) return false;
  return isProjectMember(user, project);
}

export function canEditTask(db: Database, user: User, task: Task): boolean {
  const list = db.lists.find((l) => l.id === task.listId);
  if (!list) return false;
  if (list.scope === 'personal') return list.ownerId === user.id;
  const project = db.projects.find((p) => p.id === list.projectId);
  if (!project || !isProjectMember(user, project)) return false;
  // 与服务端 BE-PRM-02 一致：普通成员只能编辑本人任务，项目负责人可编辑项目内他人任务。
  return project.ownerId === user.id || task.assigneeId === user.id;
}

export function canEditList(db: Database, user: User, list: TaskList): boolean {
  if (isAdmin(user)) return true;
  if (list.scope === 'personal') return list.ownerId === user.id;
  const project = db.projects.find((p) => p.id === list.projectId);
  return !!project && isProjectMember(user, project);
}

/**
 * 清单的结构管理（改名/删除）比“使用清单”更严格：
 * 个人清单仅本人/管理员；项目清单仅项目负责人/管理员。
 */
export function canManageList(db: Database, user: User, list: TaskList): boolean {
  if (isAdmin(user)) return true;
  if (list.scope === 'personal') return list.ownerId === user.id;
  const project = db.projects.find((p) => p.id === list.projectId);
  return !!project && canManageProject(user, project);
}

export function canManageProject(user: User, project: Project): boolean {
  return isAdmin(user) || project.ownerId === user.id;
}

export function canCreateProject(user: User): boolean {
  return isAdmin(user) || user.roles.includes('owner');
}

export function canUploadEvidence(
  _db: Database,
  user: User,
  batch: DeliveryBatch,
  project: Project | undefined,
): boolean {
  if (batch.status === 'delivered') return false;
  if (!project) return false;
  if (isBatchApprover(user, batch)) return false;
  return isAdmin(user) || isProjectMember(user, project);
}

export function canApproveSide(_db: Database, user: User, batch: DeliveryBatch, side: ApprovalSide): boolean {
  if (batch.status !== 'pending') return false;
  const assigned = side === 'product' ? batch.productApproverId : batch.testApproverId;
  if (!assigned || assigned !== user.id) return false;
  if (isAdmin(user)) return true;
  return user.roles.includes(side === 'product' ? 'productApprover' : 'testApprover');
}

export function canConfirmDelivery(db: Database, user: User, batch: DeliveryBatch): boolean {
  if (batch.status !== 'pending') return false;
  const project = db.projects.find((p) => p.id === batch.projectId);
  if (!project) return false;
  if (isBatchApprover(user, batch)) return false;
  return isAdmin(user) || project.ownerId === user.id;
}

export function canGenerateReport(db: Database, user: User, batch: DeliveryBatch): boolean {
  // 服务端 BE-RSK-01：项目成员（含被指派审批人）均可生成报告。
  const project = db.projects.find((p) => p.id === batch.projectId);
  if (!project) return false;
  return isAdmin(user) || isProjectMember(user, project);
}

export function canViewBatch(db: Database, user: User, batch: DeliveryBatch): boolean {
  if (isAdmin(user)) return true;
  if (isBatchApprover(user, batch)) return true;
  const project = db.projects.find((p) => p.id === batch.projectId);
  return !!project && isProjectMember(user, project);
}

export function canViewTask(db: Database, user: User, task: Task): boolean {
  if (isAdmin(user)) return true;
  const list = db.lists.find((l) => l.id === task.listId);
  if (!list) return false;
  if (list.scope === 'personal') return list.ownerId === user.id;
  const project = db.projects.find((p) => p.id === list.projectId);
  return !!project && canViewProject(db, user, project);
}

/**
 * 任务在工作区界面中的真实可见性（与 buildVisibleData 的口径一致）：
 * 个人清单任务只对清单 owner 可见，管理员也不例外；项目任务按项目可见性。
 *
 * 风险报告必须用这个函数做脱敏依据。不能只看 task.projectId 是否存在：
 * 个人清单任务没有 projectId，若按“无 projectId 即可见”处理会泄露给其他成员。
 */
export function canViewTaskInWorkspace(db: Database, user: User, task: Task): boolean {
  const list = db.lists.find((l) => l.id === task.listId);
  if (!list) return false;
  if (list.scope === 'personal') return list.ownerId === user.id;
  const project = db.projects.find((p) => p.id === list.projectId);
  return !!project && canViewProject(db, user, project);
}

export function projectCapabilities(db: Database, user: User, project: Project): ProjectCapabilities {
  const view = canViewProject(db, user, project);
  const member = isProjectMember(user, project);
  const manage = view && canManageProject(user, project);
  return {
    view,
    manageProject: manage,
    manageMembers: manage,
    manageLists: manage,
    editTasks: view && (isAdmin(user) || member),
    generateReport: view && (isAdmin(user) || member),
    createBatch: manage,
    viewAllWorkload: view && (isAdmin(user) || project.ownerId === user.id),
  };
}

export function batchCapabilities(db: Database, user: User, batch: DeliveryBatch): BatchCapabilities {
  const project = db.projects.find((p) => p.id === batch.projectId);
  const view = canViewBatch(db, user, batch);
  return {
    view,
    manage: view && batch.status !== 'delivered' && !!project && (isAdmin(user) || project.ownerId === user.id),
    uploadEvidence: view && canUploadEvidence(db, user, batch, project),
    confirmDelivery: view && canConfirmDelivery(db, user, batch),
    generateReport: view && canGenerateReport(db, user, batch),
    approveProduct: view && canApproveSide(db, user, batch, 'product'),
    approveTest: view && canApproveSide(db, user, batch, 'test'),
  };
}

export function visibleUserDirectory(db: Database, user: User): User[] {
  if (isAdmin(user)) return db.users;
  return db.users.filter((u) => u.id === user.id || db.projects.some((p) => canViewProject(db, user, p) && (p.memberIds.includes(u.id) || p.ownerId === u.id)));
}
