export type Role = 'admin' | 'owner' | 'member' | 'productApprover' | 'testApprover';
export type Priority = 'high' | 'medium' | 'low';
export type TaskStatus = 'todo' | 'done' | 'archived';
export type Recurrence = 'none' | 'daily' | 'weekly';
export type ListScope = 'personal' | 'project';
export type BatchStatus = 'draft' | 'pending' | 'delivered';
/** 服务端批次五态；兼容 DTO 仍保留折叠后的 status，展示与操作以该字段为准。 */
export type BatchPhase = 'draft' | 'approving' | 'pending_confirmation' | 'delivered' | 'cancelled';
export type ApprovalSide = 'product' | 'test';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected';
export type Audience = 'product' | 'test' | 'shared';
export type EvidenceKind = 'file' | 'link' | 'note';

export interface User {
  id: string;
  name: string;
  email: string;
  roles: Role[];
  dailyCapacityHours: number;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  ownerId: string;
  memberIds: string[];
  startDate?: string;
  endDate?: string;
  dailyHoursPerMember: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskList {
  id: string;
  name: string;
  scope: ListScope;
  ownerId: string;
  projectId?: string;
  /** 服务端兼容投影：清单已逻辑删除，但归档任务仍保留 list_id 与名称快照。 */
  deleted?: boolean;
  createdAt: string;
}

export interface Task {
  id: string;
  title: string;
  description: string;
  listId: string;
  /** 清单名称快照，清单删除后归档任务仍可展示原清单。 */
  listName?: string;
  listDeleted?: boolean;
  projectId?: string;
  milestoneId?: string;
  assigneeId?: string;
  creatorId: string;
  dueDate?: string;
  commitmentDate?: string;
  priority: Priority;
  /** 任务当前版本号（服务端乐观锁，前端更新时回传）。 */
  version?: number;
  tags: string[];
  estimateHours?: number;
  status: TaskStatus;
  completedAt?: string;
  archivedAt?: string;
  preArchiveStatus?: 'todo' | 'done';
  recurrence: Recurrence;
  seriesId?: string;
  recurrenceGenerated: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Dependency {
  id: string;
  predecessorId: string;
  successorId: string;
  createdBy: string;
  createdAt: string;
}

export interface Milestone {
  id: string;
  projectId: string;
  name: string;
  date: string;
  description?: string;
  taskIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalReassignment {
  side: ApprovalSide;
  previousApproverId?: string;
  newApproverId?: string;
  changedBy: string;
  changedAt: string;
  /** 改派时被作废的审批记录；没有有效审批时为空。 */
  invalidatedApproval?: {
    id: string;
    status: ApprovalStatus;
    actedBy?: string;
    actedAt?: string;
    approvalEpoch: number;
  };
}

export interface DeliveryBatch {
  id: string;
  projectId: string;
  name: string;
  taskIds: string[];
  currentCandidateId: string;
  approvalEpoch: number;
  promiseDate: string;
  status: BatchStatus;
  /** 服务端真实五态（draft/approving/pending_confirmation/delivered/cancelled）；mock 模式无此字段。 */
  serverStatus?: BatchPhase;
  productApproverId?: string;
  testApproverId?: string;
  /** 审批人改派审计记录（追加写入，不覆盖历史）。 */
  approverHistory?: ApprovalReassignment[];
  createdBy: string;
  deliveredAt?: string;
  deliveredBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CandidateVersion {
  id: string;
  batchId: string;
  versionNo: number;
  label: string;
  notes: string;
  createdBy: string;
  createdAt: string;
}

export interface Evidence {
  id: string;
  batchId: string;
  candidateId: string;
  purpose: string;
  audience: Audience;
  kind: EvidenceKind;
  title: string;
  fileName?: string;
  size?: number;
  url?: string;
  text?: string;
  contentHash: string;
  versionNo: number;
  previousVersionId?: string;
  identicalReupload: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface Approval {
  id: string;
  batchId: string;
  candidateId: string;
  side: ApprovalSide;
  status: ApprovalStatus;
  setHash?: string;
  approvalEpoch: number;
  actedBy?: string;
  actedAt?: string;
  comment?: string;
  createdAt: string;
}

export interface RiskSnapshotEvidence {
  purpose: string;
  audience: Audience;
  versionId: string;
  versionNo: number;
  contentHash: string;
  title: string;
}

export interface RiskSnapshotApproval {
  side: ApprovalSide;
  status: string;
  actedBy?: string;
  actedAt?: string;
  assignedUserId?: string;
  candidateId: string;
  setHash?: string;
  approvalEpoch: number;
}

export interface RiskSnapshotDependencyEdge {
  id: string;
  predecessorId: string;
  successorId: string;
}

export interface RiskSnapshotSourceDelay {
  taskId: string;
  delayDays: number;
}

export interface RiskSnapshotImpact {
  taskId: string;
  delayDays: number;
  sources: string[];
  /**
   * 每个前置来源在生成基准日的逾期天数。
   * 查看者投影只保留自己可见的来源，并按这些延迟重算 delayDays，
   * 避免隐藏来源参与报告过期比较；旧报告没有该字段时退回来源集合比较。
   */
  sourceDelays?: RiskSnapshotSourceDelay[];
  milestoneId?: string;
}

export interface RiskSnapshotTask {
  taskId: string;
  title: string;
  assigneeId?: string;
  dueDate?: string;
  promiseDate?: string;
  status: TaskStatus;
  milestoneId?: string;
  /** 生成时刻的里程碑名称；改名后旧报告仍展示生成时名称。 */
  milestoneName?: string;
  milestoneDate?: string;
  milestoneStatus?: string;
}

export interface RiskSnapshot {
  batchId: string;
  /** 生成时刻的批次/项目名称；报告头必须使用快照值，避免改名后旧报告正文被改写。 */
  batchName?: string;
  projectName?: string;
  batchStatus: BatchStatus;
  promiseDate: string;
  projectId: string;
  /** 生成报告时的“今天”；跨天后逾期/影响天数随之变化，旧报告必须标记过期。 */
  today?: string;
  candidate: { id: string; versionNo: number; label: string };
  evidence: RiskSnapshotEvidence[];
  approvals: RiskSnapshotApproval[];
  tasks: RiskSnapshotTask[];
  /** 与批次任务连通的相关依赖边；用于检测依赖图增删。 */
  dependencyEdges?: RiskSnapshotDependencyEdge[];
  /** 由依赖推导出的批次任务影响（含里程碑）；用于检测影响传播变化。 */
  dependencyImpacts?: RiskSnapshotImpact[];
  generatedAt: string;
  generatedBy: string;
}

export type RiskReasonCategory = 'overdue' | 'dependency' | 'approval' | 'evidence' | 'promise';

/** 结构化前置任务引用：渲染时按查看者权限重新脱敏，而不是信任生成者拼好的字符串。 */
export interface RiskTaskRef {
  taskId: string;
  projectId?: string;
  title: string;
}

export interface RiskReason {
  id: string;
  category: RiskReasonCategory;
  title: string;
  detail: string;
  taskId?: string;
  milestoneId?: string;
  approvalSide?: ApprovalSide;
  /** 仅依赖影响原因使用：生成时可见/不可见来源的结构化引用。 */
  sourceRefs?: RiskTaskRef[];
  subjectTitle?: string;
  milestoneName?: string;
  delayDays?: number;
}

export interface RiskAffectedTask {
  taskId: string;
  title: string;
  assigneeId?: string;
  dueDate?: string;
  promiseDate?: string;
  milestoneName?: string;
  impactDays: number;
  status: TaskStatus;
}

export interface RiskContact {
  role: string;
  userId?: string;
  /** 关联的前置任务；个人清单任务没有 projectId，脱敏时必须回查 taskId。 */
  taskId?: string;
  name: string;
  action: string;
  hidden: boolean;
  /** 联系人所属项目；查看者无权访问时整条联系人脱敏。 */
  projectId?: string;
}

export interface RiskSource {
  type: 'task' | 'milestone' | 'evidence' | 'approval' | 'batch';
  id: string;
  label: string;
  updatedAt: string;
  hidden: boolean;
  href?: string;
  projectId?: string;
}

export interface RiskContent {
  reasons: RiskReason[];
  affected: RiskAffectedTask[];
  contacts: RiskContact[];
  sources: RiskSource[];
  basedOn?: string;
}

export interface RiskReport {
  id: string;
  batchId: string;
  snapshot: RiskSnapshot;
  content: RiskContent;
  generatedBy: string;
  generatedAt: string;
  /** 该报告已被同一批次的新版本替代；旧报告保留但永远标记为过期。 */
  supersededBy?: string;
  supersededAt?: string;
  /** 服务端模式：服务端持久化的报告状态，优先于客户端重算。 */
  serverStatus?: 'valid' | 'expired';
  serverExpiredReason?: string;
  serverExpiredReasonText?: string;
  serverDisposition?: 'valid' | 'expired' | 'superseded';
}

export interface SavedView {
  id: string;
  userId: string;
  name: string;
  filters: TaskFilters;
  sort: TaskSort;
  createdAt: string;
  updatedAt: string;
}

export interface TaskFilters {
  status?: 'todo' | 'done' | 'all';
  listId?: string;
  projectId?: string;
  assigneeId?: string;
  priorities?: Priority[];
  tags?: string[];
  due?: 'today' | 'overdue' | 'next7' | 'custom';
  from?: string;
  to?: string;
}

export type TaskSort = 'due-asc' | 'priority-desc' | 'created-desc';

export interface IdempotencyRecord {
  key: string;
  operation: string;
  actorId: string;
  payloadHash: string;
  result: unknown;
  createdAt: string;
}

export interface Database {
  meta: {
    schemaVersion: 1;
    seedVersion: 1;
    revision: number;
    createdAt: string;
    updatedAt: string;
  };
  users: User[];
  projects: Project[];
  lists: TaskList[];
  tasks: Task[];
  dependencies: Dependency[];
  /** 兼容投影专用：无权限来源的跨项目依赖，只包含可见后继与固定文案。 */
  hiddenDependencies?: DependencyView[];
  milestones: Milestone[];
  batches: DeliveryBatch[];
  candidates: CandidateVersion[];
  evidence: Evidence[];
  approvals: Approval[];
  reports: RiskReport[];
  savedViews: SavedView[];
  idempotency: IdempotencyRecord[];
  /**
   * 仅查看者投影作用域携带，不持久化：原始库中存在、但当前身份不可见的任务 ID。
   * 报告过期判定靠它区分“权限隐藏”（不参与比较）与“真实删除”（必须判为变化）。
   */
  hiddenTaskIds?: string[];
}

export interface DemoFlags {
  failNext: boolean;
  failAlways: boolean;
  responseLostNext: boolean;
  slowNetwork: boolean;
}

export interface Session {
  actorId: string;
  demoFlags: DemoFlags;
}

export interface ApprovalView {
  side: ApprovalSide;
  status: 'approved' | 'rejected' | 'pending' | 'invalidated';
  record?: Approval;
  reasons: string[];
  setHash: string;
  evidence: Evidence[];
  assignedUserId?: string;
  canApprove: boolean;
  canReject: boolean;
}

export interface BatchApprovals {
  product: ApprovalView;
  test: ApprovalView;
  bothValid: boolean;
  confirmBlockReason?: string;
}

export interface DependencyView {
  id: string;
  predecessorId?: string;
  successorId: string;
  crossProject: boolean;
  hidden: boolean;
  delayed: boolean;
  delayDays: number;
}

export interface ProjectCapabilities {
  view: boolean;
  manageProject: boolean;
  manageMembers: boolean;
  manageLists: boolean;
  editTasks: boolean;
  generateReport: boolean;
  createBatch: boolean;
  viewAllWorkload: boolean;
}

export interface BatchCapabilities {
  view: boolean;
  manage: boolean;
  uploadEvidence: boolean;
  confirmDelivery: boolean;
  generateReport: boolean;
  approveProduct: boolean;
  approveTest: boolean;
}

export interface VisibleData {
  actor: User;
  users: User[];
  projects: Project[];
  lists: TaskList[];
  tasks: Task[];
  /** 原始库中存在、但当前身份不可见的任务；用于 reportStatus 区分隐藏与删除。 */
  hiddenTaskIds: string[];
  dependencies: DependencyView[];
  milestones: Milestone[];
  batches: DeliveryBatch[];
  candidates: CandidateVersion[];
  evidence: Evidence[];
  approvals: Approval[];
  reports: RiskReport[];
  savedViews: SavedView[];
  projectCaps: Record<string, ProjectCapabilities>;
  batchCaps: Record<string, BatchCapabilities>;
}

export interface TaskFormInput {
  title: string;
  description: string;
  listId: string;
  assigneeId?: string;
  dueDate?: string;
  priority: Priority;
  tags: string[];
  estimateHours?: number;
  commitmentDate?: string;
  /** 乐观锁版本；编辑既有任务时由表单带入。 */
  version?: number;
  recurrence: Recurrence;
  milestoneId?: string;
}

export interface WorkloadPreview {
  visible: boolean;
  userId: string;
  date: string;
  personalHours: number;
  personalCapacity: number;
  personalOver: boolean;
  projectId?: string;
  projectName?: string;
  projectHours: number;
  projectCapacity: number;
  projectOver: boolean;
}
