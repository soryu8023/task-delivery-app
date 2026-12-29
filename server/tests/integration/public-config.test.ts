import { afterEach, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp | null = null;

afterEach(async () => {
  if (ctx) await ctx.close();
  ctx = null;
});

describe('公共运行时配置', () => {
  it('DEMO_MODE=0 返回 demoMode=false，且不缓存、不种 Cookie、不泄露其它字段', async () => {
    ctx = await createTestApp({ DEMO_MODE: '0' });
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/public/config' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ demoMode: false });
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('DEMO_MODE=1 返回 demoMode=true', async () => {
    ctx = await createTestApp({ DEMO_MODE: '1' });
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/public/config' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ demoMode: true });
    expect(res.headers['cache-control']).toContain('no-store');
  });

  it('登录会话回显服务端已保存的演示开关', async () => {
    ctx = await createTestApp({ DEMO_MODE: '1' });
    const { Client } = await import('../helpers/app.js');
    const lin = new Client(ctx.app);
    await lin.login('lin');
    const saved = await lin.json<{ flags: Record<string, boolean> }>({
      method: 'POST',
      url: '/api/v1/demo/flags',
      payload: { slowNetwork: true },
    });
    expect(saved.status).toBe(200);
    const session = await lin.json<{ demoFlags: Record<string, boolean>; demoMode: boolean }>({
      method: 'GET',
      url: '/api/v1/auth/session',
    });
    expect(session.status).toBe(200);
    expect(session.body.demoMode).toBe(true);
    expect(session.body.demoFlags.slowNetwork).toBe(true);
  });
});
