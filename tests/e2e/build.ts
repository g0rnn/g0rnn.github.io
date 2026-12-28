import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { WORKER } from '../fake/worker.ts';

export const root = join(import.meta.dirname, '../..');
export const site = join(root, 'node_modules/.cache/editor-e2e/site');

/** 가짜 Worker를 보는 사이트를 따로 만든다. 배포용 dist는 건드리지 않는다. */
export default function build(): void {
  execFileSync('npx', ['astro', 'build', '--outDir', site], {
    cwd: root,
    env: { ...process.env, PUBLIC_EDITOR_WORKER_URL: WORKER },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}
