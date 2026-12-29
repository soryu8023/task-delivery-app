import test from 'node:test';
import assert from 'node:assert/strict';
import { assertBuildApiMode } from './build-policy.mjs';

test('production 构建未设置 VITE_API_MODE 时失败', () => {
  assert.throws(
    () => assertBuildApiMode({ mode: 'production', env: {}, fileEnv: {} }),
    /VITE_API_MODE=server/,
  );
});

test('production 构建注入 server 时通过', () => {
  assert.equal(assertBuildApiMode({ mode: 'production', env: { VITE_API_MODE: 'server' } }), 'server');
});

test('production 构建注入 mock 时失败（不能产出可发布 mock 制品）', () => {
  assert.throws(
    () => assertBuildApiMode({ mode: 'production', env: { VITE_API_MODE: 'mock' } }),
    /生产构建必须注入 VITE_API_MODE=server/,
  );
});

test('mock 模式显式注入 mock 时通过', () => {
  assert.equal(assertBuildApiMode({ mode: 'mock', env: { VITE_API_MODE: 'mock' } }), 'mock');
});

test('fileEnv 中的 server 也能被识别（用于 .env 显式配置）', () => {
  assert.equal(assertBuildApiMode({ mode: 'production', env: {}, fileEnv: { VITE_API_MODE: 'server' } }), 'server');
});

test('非法 VITE_API_MODE 直接失败', () => {
  assert.throws(
    () => assertBuildApiMode({ mode: 'mock', env: { VITE_API_MODE: 'staging' } }),
    /取值非法/,
  );
});
