# Workplan · 任务与交付管理 Web 应用

面向小团队的私有部署任务与交付管理应用：任务清单与视图、交付批次与材料证据、产品/测试双审批、规则化交付风险报告、账号权限、审计与健康检查在同一仓库内交付。

- 技术形态：React 18 + Vite 6 + TypeScript（前端），Fastify 5 + `@libsql/client` SQLite（后端，单进程）。
- 复用来源：`yd-workplan`（基线 `5355bb71ee41bf6fa74b780427edb6b8144bbea7`），在其上增量实现需求；复用清单见工作区根目录 `reuse-report.json`。
- 部署：Node >= 20，单进程 + SQLite，前后端同源。生产部署、迁移、备份与回滚步骤见 [docs/deployment.md](docs/deployment.md)。

## 快速开始

```bash
npm ci                 # 锁文件安装依赖

# 开发（mock 演示，不写入真实业务库）
npm run dev

# 真实服务端模式（开发）
npm run db:migrate
DEMO_MODE=1 SEED_PASSWORD='your-demo-password' npm run db:seed
DEMO_MODE=1 npm run dev:server          # 默认 127.0.0.1:5174
VITE_API_MODE=server npm run dev        # 前端代理 /api -> 5174
```

演示种子仅用于非生产环境。生产环境禁止 `DEMO_MODE=1`，且不会自动写入演示账号或演示业务数据。

## 构建与启动（生产）

```bash
npm run build          # 前端生产制品（server 模式）+ verify:dist；要求干净提交
npm run build:server   # 服务端 TypeScript -> server/dist

NODE_ENV=production \
  AUTO_MIGRATE=0 \
  DATA_DIR=/var/lib/workplan \
  DATABASE_URL=file:/var/lib/workplan/workplan.db \
  COOKIE_SECURE=true \
  SEED_PASSWORD='***' \
  node server/dist/main.js migrate

NODE_ENV=production \
  DATA_DIR=/var/lib/workplan \
  DATABASE_URL=file:/var/lib/workplan/workplan.db \
  SEED_PASSWORD='***' \
  node server/dist/main.js seed-admin

NODE_ENV=production AUTO_MIGRATE=0 STATIC_DIR=./dist \
  DATA_DIR=/var/lib/workplan \
  DATABASE_URL=file:/var/lib/workplan/workplan.db \
  node server/dist/main.js
```

- `GET /healthz`：进程存活；`GET /readyz`：数据库、迁移与前端制品就绪（异常 503）。
- 初始管理员通过 `seed-admin` 与显式 `SEED_PASSWORD` 创建；不开放自助注册。
- 生产默认 `COOKIE_SECURE=true`、`FRONTEND_ARTIFACT_CHECK=enforce`。
- 登录后会话 Cookie 为 `wp_session`（HttpOnly），CSRF Cookie 为 `wp_csrf`；非 GET 写请求需 `X-CSRF-Token`，业务写需 `Idempotency-Key`。

## 主要能力

- 任务与清单：标题、描述、负责人、截止日期、任务级承诺日期、优先级（高/中/低）、标签、估算工时、里程碑、重复规则（`none/daily/weekly`）、依赖、交付批次与归档状态。
- 视图与导入：今天（待办且截止日=今天）、逾期（待办且截止日<今天）、归档、全部；保存自定义视图（同名返回 409）；CSV 固定 8 列、≤1000 行、默认 1 MiB（`MAX_CSV_BYTES` 可配置），先预览后确认。
- 重复任务：完成当期同事务生成下一期并防重；重复任务必须设置截止日期。
- 交付管理：草稿/审批中/待确认/已交付/已取消五态；任务按批次关联；候选版本为批次版本；材料仅系统内上传（multipart，内容寻址不可变版本）；产品/测试双审批；仅项目 owner 可确认交付并写入不可变快照。
- 风险报告：确定性规则生成；同批次仅一份当前有效报告，新报告替代旧报告并保留历史；材料/审批/候选/批次状态/承诺/任务排程/依赖/里程碑/项目容量变化触发过期；跨自然日读时惰性过期；过期或被替代时返回原因并支持重新生成。
- 安全与审计：会话 Cookie、CSRF、幂等键、项目成员权限投影（非成员 404，不泄露对象名称/内容）、管理员账号管理与审计查询（不可变审计表，含 IP）。
- 健康检查：`/healthz`、`/readyz`。

## 验证命令

```bash
npm run lint
npm run lint:server
npm run build
npm run build:server
npm test            # 前端/领域/服务层（Vitest + jsdom）
npm run test:server # 后端集成/单元（真实 SQLite 临时库）
npm run test:build  # 构建与制品校验脚本测试
```

本轮真实执行结果、已知限制与未验证项记录在工作区根目录 `implementation.md`。

## 已知限制与范围外

- 未实现：独立审计 UI（以管理员审计 API 与不可变记录验收）；自助注册/SSO；外部链接或跨批次材料；电子签章/病毒扫描/消息通知；容器/自动备份；多实例高可用。
- `must_change_password` 仅存储/返回，未强制首次登录改密。
- 任务级承诺日期当前不参与风险报告与报告过期（`DA-01`，待产品确认）；跨天过期按“报告基准日早于当前自然日”实现（`DA-02`，待产品确认）。
- `compat/database` 为迁移期只读投影，页面级 API 迁移（阶段 2）未完成。
- 许可证：资产未声明开源许可证；发布/外供前须补齐权利人授权证据并归档（发布闸门）。
- 未验证：1 万任务性能、多浏览器矩阵、OpenAPI 自动契约测试、TLS/反向代理实际部署、备份恢复演练。

## 目录

```text
server/          Fastify 服务、迁移（001/002）、OpenAPI、测试
src/             React 前端、领域规则与页面测试
scripts/         前端构建、制品校验与测试
public/          CSV 模板与静态资源
docs/            部署与运维文档
```
