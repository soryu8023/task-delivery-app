import { resolve } from 'node:path';
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v == null || v === '' ? def : v === '1' || v.toLowerCase() === 'true'));

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().positive().default(5174),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().optional(),
  DATA_DIR: z.string().default('./data'),
  DEFAULT_TIMEZONE: z.string().default('Asia/Shanghai'),
  SESSION_ABSOLUTE_HOURS: z.coerce.number().positive().default(168),
  SESSION_IDLE_HOURS: z.coerce.number().positive().default(12),
  COOKIE_SECURE: z.string().optional(),
  STATIC_DIR: z.string().default('./dist'),
  FRONTEND_ARTIFACT_CHECK: z.enum(['off', 'warn', 'enforce']).optional(),
  COOKIE_NAME: z.string().default('wp_session'),
  CSRF_COOKIE_NAME: z.string().default('wp_csrf'),
  IDEMPOTENCY_TTL_DAYS: z.coerce.number().min(30).default(30),
  IDEMPOTENCY_TOMBSTONE_DAYS: z.coerce.number().min(30).default(90),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(50),
  MAX_CSV_BYTES: z.coerce.number().positive().default(1024 * 1024),
  DEMO_MODE: bool(false),
  AUTO_MIGRATE: bool(true),
  FAKE_NOW: z.string().optional(),
  LOG_LEVEL: z.string().default('info'),
  TRUST_PROXY: bool(false),
  SEED_PASSWORD: z.string().optional(),
  SEED_VERSION: z.string().default('demo-v1'),
  SEED_ADMIN_USERNAME: z.string().default('admin'),
  SEED_ADMIN_DISPLAY_NAME: z.string().default('系统管理员'),
});

export type FrontendArtifactCheck = 'off' | 'warn' | 'enforce';

export type Config = z.infer<typeof schema> & {
  databaseUrl: string;
  cookieSecure: boolean;
  staticDir: string;
  staticDirExplicit: boolean;
  frontendArtifactCheck: FrontendArtifactCheck;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`配置无效: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const raw = parsed.data;
  if (raw.DEMO_MODE && raw.NODE_ENV === 'production') {
    throw new Error('DEMO_MODE 不能在生产环境开启');
  }
  if (raw.FAKE_NOW && !['test', 'development', 'demo'].includes(raw.NODE_ENV) && !raw.DEMO_MODE) {
    throw new Error('FAKE_NOW 仅允许测试/演示环境使用');
  }
  if (raw.FAKE_NOW && Number.isNaN(Date.parse(raw.FAKE_NOW))) {
    throw new Error('FAKE_NOW 不是合法时间');
  }
  if (raw.IDEMPOTENCY_TOMBSTONE_DAYS < raw.IDEMPOTENCY_TTL_DAYS) {
    throw new Error('IDEMPOTENCY_TOMBSTONE_DAYS 不能小于 IDEMPOTENCY_TTL_DAYS');
  }
  const cookieSecure =
    raw.COOKIE_SECURE == null || raw.COOKIE_SECURE === ''
      ? raw.NODE_ENV === 'production'
      : raw.COOKIE_SECURE === '1' || raw.COOKIE_SECURE.toLowerCase() === 'true';
  const databaseUrl = raw.DATABASE_URL ?? `file:${raw.DATA_DIR}/workplan.db`;
  const staticDir = resolve(raw.STATIC_DIR || './dist');
  const staticDirExplicit = Boolean(env.STATIC_DIR && env.STATIC_DIR.trim());
  const frontendArtifactCheck: FrontendArtifactCheck =
    raw.FRONTEND_ARTIFACT_CHECK ?? (raw.NODE_ENV === 'production' ? 'enforce' : 'warn');
  return { ...raw, databaseUrl, cookieSecure, staticDir, staticDirExplicit, frontendArtifactCheck };
}
