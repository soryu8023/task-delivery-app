
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  system_role TEXT NOT NULL DEFAULT 'user' CHECK (system_role IN ('user','admin')),
  daily_capacity_hours REAL NOT NULL DEFAULT 8 CHECK (daily_capacity_hours > 0),
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0,1)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  disabled_at TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  csrf_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX ix_sessions_user ON sessions(user_id, revoked_at);

CREATE TABLE login_attempts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  ip TEXT NOT NULL,
  attempted_at TEXT NOT NULL,
  success INTEGER NOT NULL CHECK (success IN (0,1))
);
CREATE INDEX ix_login_attempts_lookup ON login_attempts(username, ip, attempted_at);

CREATE TABLE demo_flags (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  flags_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  owner_id TEXT NOT NULL REFERENCES users(id),
  daily_hours_per_member REAL NOT NULL DEFAULT 8 CHECK (daily_hours_per_member > 0),
  start_date TEXT,
  end_date TEXT,
  schedule_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_projects_owner ON projects(owner_id);

CREATE TABLE project_members (
  project_id TEXT NOT NULL REFERENCES projects(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  joined_at TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE project_member_roles (
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','member','product_approver','test_approver')),
  PRIMARY KEY (project_id, user_id, role),
  FOREIGN KEY (project_id, user_id) REFERENCES project_members(project_id, user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX ux_project_single_owner ON project_member_roles(project_id) WHERE role = 'owner';
CREATE INDEX ix_project_member_roles_user ON project_member_roles(user_id, role);

CREATE TABLE lists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('personal','project')),
  owner_id TEXT NOT NULL REFERENCES users(id),
  project_id TEXT REFERENCES projects(id),
  is_inbox INTEGER NOT NULL DEFAULT 0 CHECK (is_inbox IN (0,1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((scope = 'personal' AND project_id IS NULL) OR (scope = 'project' AND project_id IS NOT NULL AND is_inbox = 0))
);
CREATE UNIQUE INDEX ux_lists_inbox ON lists(owner_id) WHERE scope = 'personal' AND is_inbox = 1 AND deleted_at IS NULL;
CREATE UNIQUE INDEX ux_lists_personal_name ON lists(owner_id, name COLLATE NOCASE) WHERE scope = 'personal' AND deleted_at IS NULL;
CREATE UNIQUE INDEX ux_lists_project_name ON lists(project_id, name COLLATE NOCASE) WHERE scope = 'project' AND deleted_at IS NULL;

CREATE TABLE milestones (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  date TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','achieved')),
  achieved_at TEXT,
  achieved_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status <> 'achieved' OR achieved_at IS NOT NULL)
);
CREATE UNIQUE INDEX ux_milestones_project_name ON milestones(project_id, name COLLATE NOCASE);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  list_id TEXT NOT NULL REFERENCES lists(id),
  project_id TEXT REFERENCES projects(id),
  assignee_id TEXT REFERENCES users(id),
  creator_id TEXT NOT NULL REFERENCES users(id),
  due_date TEXT,
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('high','medium','low')),
  estimate_hours REAL CHECK (estimate_hours IS NULL OR (estimate_hours > 0 AND estimate_hours * 2 = CAST(estimate_hours * 2 AS INTEGER))),
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','done','archived')),
  completed_at TEXT,
  completed_by TEXT REFERENCES users(id),
  archived_at TEXT,
  deleted_at TEXT,
  series_id TEXT,
  period_due_date TEXT,
  recurrence TEXT NOT NULL DEFAULT 'none' CHECK (recurrence IN ('none','daily','weekly')),
  remind_after TEXT,
  list_name_snapshot TEXT,
  active_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (recurrence = 'none' OR due_date IS NOT NULL),
  CHECK (status <> 'archived' OR completed_at IS NOT NULL),
  CHECK (status <> 'done' OR completed_at IS NOT NULL)
);
CREATE UNIQUE INDEX ux_tasks_series_period ON tasks(series_id, period_due_date) WHERE series_id IS NOT NULL AND period_due_date IS NOT NULL;
CREATE INDEX ix_tasks_assignee_due ON tasks(assignee_id, status, due_date);
CREATE INDEX ix_tasks_list_status ON tasks(list_id, status, updated_at);
CREATE INDEX ix_tasks_project_due ON tasks(project_id, status, due_date);
CREATE INDEX ix_tasks_active_batch ON tasks(active_batch_id);
CREATE INDEX ix_tasks_deleted ON tasks(deleted_at);

CREATE TABLE tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_tags_name ON tags(name COLLATE NOCASE);

CREATE TABLE task_tags (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id),
  PRIMARY KEY (task_id, tag_id)
);
CREATE INDEX ix_task_tags_tag ON task_tags(tag_id, task_id);

CREATE TABLE milestone_tasks (
  milestone_id TEXT NOT NULL REFERENCES milestones(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  PRIMARY KEY (milestone_id, task_id)
);
CREATE INDEX ix_milestone_tasks_task ON milestone_tasks(task_id);

CREATE TABLE task_dependencies (
  id TEXT PRIMARY KEY,
  predecessor_id TEXT NOT NULL REFERENCES tasks(id),
  successor_id TEXT NOT NULL REFERENCES tasks(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (predecessor_id, successor_id),
  CHECK (predecessor_id <> successor_id)
);
CREATE INDEX ix_deps_pred ON task_dependencies(predecessor_id);
CREATE INDEX ix_deps_succ ON task_dependencies(successor_id);

CREATE TABLE saved_views (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  query_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_saved_views_name ON saved_views(user_id, name COLLATE NOCASE);

CREATE TABLE commitment_dates (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  proposed_date TEXT NOT NULL,
  effective_date TEXT,
  status TEXT NOT NULL CHECK (status IN ('proposed','confirmed','superseded')),
  confirmed_by TEXT REFERENCES users(id),
  confirmed_at TEXT,
  superseded_at TEXT,
  created_at TEXT NOT NULL,
  CHECK (status <> 'confirmed' OR (effective_date IS NOT NULL AND confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL))
);
CREATE INDEX ix_commit_project ON commitment_dates(project_id, status, created_at);
CREATE UNIQUE INDEX ux_commit_current ON commitment_dates(project_id) WHERE status = 'confirmed';

CREATE TABLE delivery_batches (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approving','pending_confirmation','delivered','cancelled')),
  submitter_id TEXT NOT NULL REFERENCES users(id),
  product_approver_id TEXT REFERENCES users(id),
  test_approver_id TEXT REFERENCES users(id),
  current_candidate_id TEXT,
  waiting_since TEXT,
  status_changed_at TEXT,
  approval_epoch INTEGER NOT NULL DEFAULT 0 CHECK (approval_epoch >= 0),
  schedule_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT,
  delivered_by TEXT REFERENCES users(id),
  cancelled_at TEXT,
  cancelled_by TEXT REFERENCES users(id),
  CHECK (status <> 'draft' OR current_candidate_id IS NULL),
  CHECK (status NOT IN ('approving','pending_confirmation','delivered') OR current_candidate_id IS NOT NULL),
  CHECK ((status = 'delivered') = (delivered_at IS NOT NULL)),
  CHECK (status = 'delivered' OR delivered_at IS NULL),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);
CREATE INDEX ix_batches_project_status ON delivery_batches(project_id, status, updated_at);

CREATE TABLE candidates (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES delivery_batches(id),
  version_no INTEGER NOT NULL CHECK (version_no > 0),
  label TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (batch_id, version_no)
);
CREATE INDEX ix_candidates_batch ON candidates(batch_id, version_no);

CREATE TRIGGER trg_batch_candidate_same_batch
BEFORE UPDATE OF current_candidate_id ON delivery_batches
WHEN NEW.current_candidate_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM candidates c WHERE c.id = NEW.current_candidate_id AND c.batch_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'candidate does not belong to batch');
END;

CREATE TABLE task_batch_links (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  batch_id TEXT NOT NULL REFERENCES delivery_batches(id),
  linked_at TEXT NOT NULL,
  unlinked_at TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  UNIQUE (task_id, batch_id)
);
CREATE UNIQUE INDEX ux_task_batch_active ON task_batch_links(task_id) WHERE active = 1;
CREATE INDEX ix_task_batch_batch ON task_batch_links(batch_id, active);
CREATE INDEX ix_task_batch_task ON task_batch_links(task_id, active);

CREATE TABLE file_objects (
  id TEXT PRIMARY KEY,
  storage_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  mime TEXT NOT NULL,
  original_name TEXT NOT NULL,
  uploaded_by TEXT NOT NULL REFERENCES users(id),
  uploaded_at TEXT NOT NULL
);
CREATE INDEX ix_files_sha ON file_objects(sha256);
CREATE TRIGGER trg_files_no_update BEFORE UPDATE ON file_objects BEGIN SELECT RAISE(ABORT, 'file object immutable'); END;
CREATE TRIGGER trg_files_no_delete BEFORE DELETE ON file_objects BEGIN SELECT RAISE(ABORT, 'file object immutable'); END;

CREATE TABLE evidence_items (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES delivery_batches(id),
  candidate_id TEXT NOT NULL REFERENCES candidates(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('product','test','shared')),
  name TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (batch_id, candidate_id, purpose, name)
);
CREATE INDEX ix_evidence_items_batch ON evidence_items(batch_id, candidate_id, purpose);

CREATE TABLE evidence_versions (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES evidence_items(id),
  version_no INTEGER NOT NULL CHECK (version_no > 0),
  file_id TEXT NOT NULL REFERENCES file_objects(id),
  file_name TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  sha256 TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  uploaded_by TEXT NOT NULL REFERENCES users(id),
  uploaded_at TEXT NOT NULL,
  UNIQUE (item_id, version_no)
);
CREATE INDEX ix_evidence_versions_item ON evidence_versions(item_id, version_no);
CREATE INDEX ix_evidence_versions_sha ON evidence_versions(sha256);
CREATE TRIGGER trg_evidence_no_update BEFORE UPDATE ON evidence_versions BEGIN SELECT RAISE(ABORT, 'evidence version immutable'); END;
CREATE TRIGGER trg_evidence_no_delete BEFORE DELETE ON evidence_versions BEGIN SELECT RAISE(ABORT, 'evidence version immutable'); END;

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES delivery_batches(id),
  candidate_id TEXT NOT NULL REFERENCES candidates(id),
  side TEXT NOT NULL CHECK (side IN ('product','test')),
  approver_id TEXT NOT NULL REFERENCES users(id),
  assigned_approver_id TEXT REFERENCES users(id),
  decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
  comment TEXT NOT NULL DEFAULT '',
  basis_json TEXT NOT NULL,
  set_hash TEXT NOT NULL,
  approval_epoch INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('valid','invalidated','rejected')),
  invalidated_at TEXT,
  invalidated_reason TEXT,
  created_at TEXT NOT NULL,
  CHECK ((decision = 'rejected') = (status = 'rejected')),
  CHECK (status <> 'invalidated' OR invalidated_at IS NOT NULL)
);
CREATE INDEX ix_approvals_side ON approvals(batch_id, candidate_id, side, created_at);
CREATE TRIGGER trg_approvals_immutable
BEFORE UPDATE OF batch_id, candidate_id, side, approver_id, assigned_approver_id, decision, comment, basis_json, set_hash, approval_epoch, created_at ON approvals
BEGIN
  SELECT RAISE(ABORT, 'approval record immutable');
END;
CREATE INDEX ix_approvals_approver ON approvals(approver_id, created_at);

CREATE TABLE approval_invalidations (
  id TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL REFERENCES approvals(id),
  reason TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  invalidated_at TEXT NOT NULL
);
CREATE TRIGGER trg_invalidation_no_update BEFORE UPDATE ON approval_invalidations BEGIN SELECT RAISE(ABORT, 'approval invalidation immutable'); END;
CREATE TRIGGER trg_invalidation_no_delete BEFORE DELETE ON approval_invalidations BEGIN SELECT RAISE(ABORT, 'approval invalidation immutable'); END;

CREATE TABLE delivery_confirmations (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL UNIQUE REFERENCES delivery_batches(id),
  candidate_id TEXT NOT NULL REFERENCES candidates(id),
  confirmed_by TEXT NOT NULL REFERENCES users(id),
  confirmed_at TEXT NOT NULL,
  approval_snapshot_json TEXT NOT NULL
);
CREATE TRIGGER trg_confirmation_no_update BEFORE UPDATE ON delivery_confirmations BEGIN SELECT RAISE(ABORT, 'delivery confirmation immutable'); END;
CREATE TRIGGER trg_confirmation_no_delete BEFORE DELETE ON delivery_confirmations BEGIN SELECT RAISE(ABORT, 'delivery confirmation immutable'); END;

CREATE TABLE risk_reports (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES delivery_batches(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  generated_by TEXT NOT NULL REFERENCES users(id),
  generated_at TEXT NOT NULL,
  as_of_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('valid','expired')),
  conclusion TEXT NOT NULL,
  blocked_count INTEGER NOT NULL DEFAULT 0,
  attention_count INTEGER NOT NULL DEFAULT 0,
  basis_json TEXT NOT NULL,
  expired_at TEXT,
  expired_reason TEXT,
  comparison_json TEXT,
  schedule_revision INTEGER,
  CHECK (status = 'valid' OR expired_at IS NOT NULL)
);
CREATE INDEX ix_reports_batch_status ON risk_reports(batch_id, status, generated_at);
CREATE TRIGGER trg_reports_content_immutable
BEFORE UPDATE OF batch_id, project_id, generated_by, generated_at, as_of_date, conclusion, blocked_count, attention_count, basis_json, schedule_revision ON risk_reports
BEGIN
  SELECT RAISE(ABORT, 'report content immutable');
END;

CREATE TABLE risk_items (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL REFERENCES risk_reports(id),
  category TEXT NOT NULL CHECK (category IN ('task_delay','milestone_delay','commitment','dependency','personal_workload','project_workload','approval_pending','approval_rejected','evidence_missing','candidate_missing','report_expired')),
  severity TEXT NOT NULL CHECK (severity IN ('blocker','attention')),
  reason TEXT NOT NULL,
  affected_task_id TEXT REFERENCES tasks(id),
  affected_milestone_id TEXT REFERENCES milestones(id),
  original_date TEXT,
  projected_date TEXT,
  delay_days INTEGER,
  next_role TEXT NOT NULL,
  next_user_id TEXT REFERENCES users(id),
  evidence_json TEXT NOT NULL DEFAULT '{}',
  path_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX ix_risk_items_report ON risk_items(report_id, severity);
CREATE TRIGGER trg_risk_items_immutable
BEFORE UPDATE ON risk_items
BEGIN
  SELECT RAISE(ABORT, 'risk item immutable');
END;
CREATE TRIGGER trg_risk_items_no_delete
BEFORE DELETE ON risk_items
BEGIN
  SELECT RAISE(ABORT, 'risk item immutable');
END;

CREATE TABLE report_expiration_events (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL REFERENCES risk_reports(id),
  trigger_type TEXT NOT NULL,
  trigger_object_id TEXT,
  reason TEXT NOT NULL,
  comparison_json TEXT NOT NULL DEFAULT '{}',
  expired_at TEXT NOT NULL
);
CREATE TRIGGER trg_report_expiration_no_update BEFORE UPDATE ON report_expiration_events BEGIN SELECT RAISE(ABORT, 'report expiration immutable'); END;
CREATE TRIGGER trg_report_expiration_no_delete BEFORE DELETE ON report_expiration_events BEGIN SELECT RAISE(ABORT, 'report expiration immutable'); END;

CREATE TABLE idempotency_records (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES users(id),
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  object_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (actor_id, operation, idempotency_key)
);
CREATE INDEX ix_idem_expiry ON idempotency_records(expires_at);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT REFERENCES users(id),
  action TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT,
  result TEXT NOT NULL CHECK (result IN ('success','failure')),
  before_json TEXT,
  after_json TEXT,
  request_id TEXT NOT NULL,
  ip TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX ix_audit_object ON audit_logs(object_type, object_id, created_at);
CREATE INDEX ix_audit_actor ON audit_logs(actor_id, created_at);
CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit immutable'); END;
CREATE TRIGGER trg_audit_no_delete BEFORE DELETE ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit immutable'); END;

CREATE TABLE csv_import_sessions (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES users(id),
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('previewed','confirmed','cancelled','expired')),
  preview_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX ix_csv_import_actor ON csv_import_sessions(actor_id, created_at);
