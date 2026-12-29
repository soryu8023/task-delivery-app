# 部署与运维手册（私有部署，Node 单进程 + SQLite）

本文对应需求 Q-08 A：轻量私有部署，提供构建、迁移、启动、配置与备份恢复说明；不内置容器/自动备份；不开放自助注册。

## 1. 运行前提

- Node.js >= 20（本轮验证环境 Node v22.23.3 / npm 10.9.9）。
- 单实例、单进程、单 SQLite 文件（OUT-03：不支持多实例高可用）。
- TLS、反向代理、WAF、主机防火墙、监控与备份由部署侧负责（OUT-04）。
- 仓库不包含 `.env` 或任何凭据；敏感配置只通过环境变量注入。

## 2. 关键环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NODE_ENV` | `development` | 生产必须为 `production` |
| `HOST` | `0.0.0.0` | 建议反向代理后运行或显式 `127.0.0.1` |
| `PORT` | `5174` | 监听端口 |
| `DATA_DIR` | `./data` | SQLite 与 `files/` 根目录 |
| `DATABASE_URL` | `file:${DATA_DIR}/workplan.db` | SQLite 连接串 |
| `STATIC_DIR` | `./dist` | 前端生产制品目录（需先 `npm run build`） |
| `DEFAULT_TIMEZONE` | `Asia/Shanghai` | 用户未设置时区时的默认自然日时区 |
| `COOKIE_SECURE` | 生产默认 `true` | 会话 Cookie Secure 属性 |
| `SESSION_ABSOLUTE_HOURS` | `168` | 会话绝对有效期 |
| `SESSION_IDLE_HOURS` | `12` | 会话空闲超时 |
| `IDEMPOTENCY_TTL_DAYS` | `30` | 幂等键活跃窗口，最小 30 天 |
| `MAX_UPLOAD_MB` | `50` | 单文件上传上限；`/auth/session` 向前端返回 |
| `MAX_CSV_BYTES` | `1048576`（1 MiB） | CSV 大小上限；错误文案与 `/auth/session` 动态使用 |
| `DEMO_MODE` | `false` | 生产禁止 `1`（启动直接失败）；生产演示端点返回 404 |
| `AUTO_MIGRATE` | `true` | 生产建议 `0`，显式迁移后再启动 |
| `FRONTEND_ARTIFACT_CHECK` | 生产 `enforce` | 校验 `dist` 制品模式/哈希 |
| `SEED_PASSWORD` | 无 | 初始管理员/演示种子显式口令；生产必须显式提供 |
| `SEED_ADMIN_USERNAME` | `admin` | `seed-admin` 创建的初始管理员用户名 |
| `SEED_ADMIN_DISPLAY_NAME` | `系统管理员` | 初始管理员显示名 |
| `TRUST_PROXY` | `false` | 反向代理场景按需开启；需保证代理保留 `Origin` |
| `FAKE_NOW` | 无 | 仅测试/演示；生产禁止 |

> 旧版本的 `REPORT_TRACK_SCHEDULE` 已移除；排程/依据变化过期始终生效。保留该环境变量不会报错但不再有开关效果。

## 3. 首次部署步骤

```bash
npm ci
npm run lint
npm run lint:server
npm run build            # 需要干净 git 提交；产出 dist 与 .build-meta.json
npm run build:server     # 产出 server/dist
```

### 3.1 迁移（单进程，唯一写库者）

```bash
NODE_ENV=production AUTO_MIGRATE=0 \
  DATA_DIR=/var/lib/workplan DATABASE_URL=file:/var/lib/workplan/workplan.db \
  node server/dist/main.js migrate
```

- 迁移按文件名顺序执行，记录 `schema_migrations(version, checksum, applied_at)`；`001_init` 不可修改，`002_task_commitment_report_lifecycle` 追加任务承诺列与报告替代约束。
- 同一时刻只允许一个进程执行迁移；任何时刻只运行一个服务实例。
- 迁移后核对：`schema_migrations` 含 `001_init` 与 `002_task_commitment_report_lifecycle`；`risk_reports` 存在 `ux_reports_current_valid` 唯一索引；同批次 `valid` 报告最多 1 份。

### 3.2 创建初始管理员

```bash
NODE_ENV=production \
  DATA_DIR=/var/lib/workplan DATABASE_URL=file:/var/lib/workplan/workplan.db \
  SEED_PASSWORD='***' SEED_ADMIN_USERNAME='admin' \
  node server/dist/main.js seed-admin
```

- 仅创建 1 个管理员账号与个人收件箱，不写入演示账号/项目/任务/批次；同一用户名重复执行幂等。
- 不要打印或记录 `SEED_PASSWORD`；首次登录后立即修改密码。
- 生产执行 `reset` 会被拒绝；不要在生产使用 `db:seed` 演示种子。

### 3.3 启动

```bash
NODE_ENV=production AUTO_MIGRATE=0 \
  HOST=127.0.0.1 PORT=5174 STATIC_DIR=./dist \
  DATA_DIR=/var/lib/workplan DATABASE_URL=file:/var/lib/workplan/workplan.db \
  COOKIE_SECURE=true \
  node server/dist/main.js
```

健康检查：

```bash
curl -fsS http://127.0.0.1:5174/healthz   # 200 status=ok
curl -fsS http://127.0.0.1:5174/readyz    # 200 status=ready, frontend.apiMode=server
curl -fsS http://127.0.0.1:5174/api/v1/public/config   # {"demoMode":false}
```

### 3.4 反向代理与 TLS

- 反向代理终止 TLS，转发到 `127.0.0.1:5174`，保留 `Origin` 与 `X-Forwarded-*`；按需设置 `TRUST_PROXY=true`。
- 代理需限制请求体上限（不建议大于 `MAX_UPLOAD_MB` 或实际需要），并对 `/api/v1` 以外的静态资源做正常缓存策略（应用已为 assets 设置 immutable，HTML 不缓存）。
- HSTS 等安全头由代理提供；应用只提供基础安全头。

## 4. 备份与恢复（部署侧责任）

- 备份对象：`${DATA_DIR}/workplan.db`、同目录 `-wal`/`-shm`（建议停服或使用 SQLite 在线备份工具获取一致快照）以及 `${DATA_DIR}/files/`（材料文件）。
- 停服备份步骤：停止服务 → 复制整个 `DATA_DIR` → 恢复服务；记录备份时间、Schema 版本与制品 commit。
- 恢复步骤：停止服务 → 备份当前目录 → 用备份替换 `DATA_DIR` → 启动同版本二进制 → 校验 `/readyz` 与管理员登录/报告读取。
- 演练建议：每季度至少一次“停服备份 → 新目录恢复 → 迁移校验 → `/readyz` → 管理员登录与抽样报告读取”，记录真实结果。
- 数据目录权限建议仅运行用户可读写；不将 `DATA_DIR` 放入静态资源目录或公开 Web 根目录。

## 5. 升级与回滚

发布顺序见实施文档/设计：备份 → 构建（干净提交）→ 迁移 → 启动 → 冒烟。

- 002 迁移在单文件事务内执行；失败整体回滚，`schema_migrations` 不会留下 002。
- 若回退旧二进制，先停服并备份当前数据，然后执行补偿 SQL 移除新唯一索引/替代不可变触发器（旧代码可继续生成多份 `valid` 报告）：

```sql
DROP INDEX IF EXISTS ux_reports_current_valid;
DROP TRIGGER IF EXISTS trg_reports_superseded_immutable;
-- tasks.commitment_date 与 risk_reports.superseded_by_report_id 可保留，旧代码会忽略新增列。
```

- 已标记过期/被替代的报告保持原状态，不伪造旧报告正文；如需当前报告由项目成员重新生成。
- 材料/确认/审批/审计等不可变记录损坏时以备份恢复为唯一路径。

## 6. 安全与运维边界

- 不开放自助注册；管理员通过 `/api/v1/admin/users` 创建成员账号（新账号固定普通用户）。
- 生产禁止 `DEMO_MODE`；演示端点 `/api/v1/demo/*` 返回 404；演示默认密码不可用。
- 会话 Cookie `wp_session` 为 HttpOnly、SameSite=Lax，生产默认 Secure；`wp_csrf` 非 HttpOnly 并与 `X-CSRF-Token` 一致。
- 业务写请求需 `Idempotency-Key`（1–128 可见 ASCII）；非 GET 需 CSRF。
- 上传仅接受白名单扩展名与魔数；不做病毒扫描（OUT-01），如需请在代理/主机层接入。
- 无自动审计清理策略、无自动备份、无多实例高可用；长期运行请评估 `audit_logs`/`report_expiration_events`/`login_attempts` 保留策略。

## 7. 发布闸门

1. 真实 lint/build/build:server/test/test:server/test:build 与真实服务冒烟均通过并留存记录。
2. 许可证授权证据（授权主体、范围、期限、限制、文件）已归档；仅有“Q-06 选择 A”的裁决不构成授权事实。
3. `DA-01`（任务级承诺是否参与风险/过期）与 `DA-02`（跨天时间型过期规则）如被产品调整，先更新 `decisions.md` 与测试再发布。
