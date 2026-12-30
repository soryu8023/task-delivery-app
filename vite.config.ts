import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { defineConfig, loadEnv, version as viteVersion, type Plugin, type ResolvedConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { assertBuildApiMode } from './scripts/build-policy.mjs';

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function listFiles(root: string, current = root): string[] {
  const out: string[] = [];
  for (const name of readdirSync(current).sort()) {
    const full = join(current, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(root, full));
    else if (statSync(full).isFile()) out.push(relative(root, full).split(sep).join('/'));
  }
  return out;
}

function extractModuleScript(html: string): string | null {
  const tags = [...html.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
  const modules = tags.filter((tag) => /\btype\s*=\s*["']module["']/i.test(tag));
  const sources = modules
    .map((tag) => tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1])
    .filter((src): src is string => typeof src === 'string');
  return sources.length === 1 ? sources[0] : null;
}

function readToolchain(): { node: string; npm: string; vite: string } {
  let npm = process.env.npm_config_user_agent?.match(/npm\/([^\s]+)/)?.[1] ?? 'unknown';
  try {
    npm = execFileSync('npm', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || npm;
  } catch {
    // 保留 user agent 中的版本或 unknown；verify-dist 会报告缺失。
  }
  return { node: process.version.replace(/^v/, ''), npm, vite: viteVersion };
}

function readGitState(root: string): { commit: string; dirty: boolean } {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { commit: /^[0-9a-f]{40}$/.test(commit) ? commit : 'unknown', dirty: status.trim().length > 0 };
  } catch {
    return { commit: 'unknown', dirty: true };
  }
}

function buildMetaPlugin(): Plugin {
  let resolved: ResolvedConfig;
  return {
    name: 'workplan-build-meta',
    apply: 'build',
    configResolved(config) {
      resolved = config;
    },
    closeBundle() {
      const outDir = resolve(resolved.root, resolved.build.outDir);
      if (!existsSync(join(outDir, 'index.html'))) return;
      const fileEnv = loadEnv(resolved.mode, resolved.root, '');
      const apiMode = process.env.VITE_API_MODE ?? fileEnv.VITE_API_MODE ?? 'mock';
      const indexHtml = readFileSync(join(outDir, 'index.html'));
      const script = extractModuleScript(indexHtml.toString('utf8'));
      const assets = listFiles(outDir)
        .filter((path) => path !== '.build-meta.json')
        .map((path) => {
          const body = readFileSync(join(outDir, path));
          return { path, bytes: body.byteLength, sha256: sha256(body) };
        });
      const git = readGitState(resolved.root);
      const meta = {
        schemaVersion: 1,
        commit: git.commit,
        dirty: git.dirty,
        apiMode,
        viteMode: resolved.mode,
        builtAt: new Date().toISOString(),
        toolchain: readToolchain(),
        index: {
          sha256: sha256(indexHtml),
          script,
        },
        assets,
      };
      writeFileSync(join(outDir, '.build-meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
      resolved.logger.info(
        `[build-meta] apiMode=${apiMode} commit=${git.commit} script=${script ?? 'unknown'} assets=${assets.length}`,
      );
    },
  };
}

export default defineConfig(({ command, mode }) => {
  if (command === 'build') {
    const fileEnv = loadEnv(mode, process.cwd(), '');
    assertBuildApiMode({ mode, env: process.env, fileEnv });
  }
  return {
    plugins: [react(), buildMetaPlugin()],
    server: {
      port: 5173,
      proxy: { '/api': { target: 'http://127.0.0.1:5174', changeOrigin: false } },
    },
    preview: { port: 4173 },
    build: { target: 'es2020' },
  };
});
