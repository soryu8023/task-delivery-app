import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp, type BuildOptions } from '../../src/app.js';
import { loadConfig, type Config } from '../../src/config.js';
import { Db } from '../../src/db/client.js';
import type { Clock } from '../../src/domain/clock.js';
import { seedDemo } from '../../src/db/seed.js';
import { migrate } from '../../src/db/migrate.js';
import { FileStorage } from '../../src/storage/files.js';

export interface TestApp {
  app: FastifyInstance;
  db: Db;
  config: Config;
  dir: string;
  close: () => Promise<void>;
}

export async function createTestApp(
  overrides: Record<string, string> = {},
  seed = true,
  clock?: Clock,
  appOptions: Pick<BuildOptions, 'staticDir' | 'frontendArtifact'> = {},
): Promise<TestApp> {
  const dir = await mkdtemp(join(tmpdir(), 'workplan-test-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: `file:${join(dir, 'test.db')}`,
    DATA_DIR: dir,
    DEMO_MODE: '1',
    FAKE_NOW: '2026-12-02T03:00:00.000Z',
    SEED_PASSWORD: 'test-password',
    AUTO_MIGRATE: '1',
    LOG_LEVEL: 'silent',
    // 既有用例不依赖仓库根 dist；需要校验制品的用例显式覆盖。
    FRONTEND_ARTIFACT_CHECK: 'off',
    ...overrides,
  });
  const db = new Db(config.databaseUrl);
  await db.init();
  await migrate(db);
  if (seed) await seedDemo(db, config, new FileStorage(join(dir, 'files')));
  const app = await buildApp({ config, db, logger: false, clock, ...appOptions });
  return {
    app,
    db,
    config,
    dir,
    close: async () => {
      await app.close();
      await db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export class Client {
  private cookies = new Map<string, string>();
  csrf = '';

  constructor(private readonly app: FastifyInstance) {}

  async login(username = 'lin', password = 'test-password'): Promise<Record<string, any>> {
    const res = await this.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username, password },
    });
    if (res.statusCode !== 200) throw new Error(`login failed ${res.statusCode}: ${res.body}`);
    this.capture(res.headers['set-cookie']);
    const body = res.json();
    this.csrf = body.csrfToken;
    return body;
  }

  private capture(setCookie: string | string[] | undefined): void {
    if (!setCookie) return;
    const list = Array.isArray(setCookie) ? setCookie : [setCookie];
    for (const raw of list) {
      const [pair] = raw.split(';');
      const idx = pair.indexOf('=');
      if (idx < 0) continue;
      this.cookies.set(pair.slice(0, idx), pair.slice(idx + 1));
    }
  }

  cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async request(options: {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    url: string;
    payload?: unknown;
    headers?: Record<string, string>;
    idempotencyKey?: string;
    csrf?: boolean;
  }) {
    const headers: Record<string, string> = {
      cookie: this.cookieHeader(),
      ...(options.headers ?? {}),
    };
    if (options.method !== 'GET') headers['x-csrf-token'] = this.csrf;
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
    if (options.payload !== undefined) headers['content-type'] = 'application/json';
    const res = await this.app.inject({
      method: options.method,
      url: options.url,
      headers,
      payload: options.payload as any,
    });
    this.capture(res.headers['set-cookie']);
    return res;
  }


  async multipart(options: {
    url: string;
    fields: Record<string, string>;
    file: { filename: string; contentType: string; content: Buffer };
    idempotencyKey: string;
  }) {
    const boundary = `----workplan${Math.random().toString(16).slice(2)}`;
    const chunks: Buffer[] = [];
    for (const [name, value] of Object.entries(options.fields)) {
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${options.file.filename}"\r\nContent-Type: ${options.file.contentType}\r\n\r\n`,
      ),
    );
    chunks.push(options.file.content);
    chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    const res = await this.app.inject({
      method: 'POST',
      url: options.url,
      headers: {
        cookie: this.cookieHeader(),
        'x-csrf-token': this.csrf,
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'idempotency-key': options.idempotencyKey,
      },
      payload: Buffer.concat(chunks),
    });
    return res;
  }

  async json<T = any>(options: Parameters<Client['request']>[0]): Promise<{ status: number; body: T }> {
    const res = await this.request(options);
    return { status: res.statusCode, body: res.json() as T };
  }
}

export function unique(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}
