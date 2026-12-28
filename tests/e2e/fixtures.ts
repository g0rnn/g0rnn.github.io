import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { FakeGitHub } from '../fake/github.ts';
import { createWorker, WORKER } from '../fake/worker.ts';
import { root, site } from './build.ts';

const SITE = 'http://localhost:4329';
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.xml': 'application/xml',
};

const listen = (server: Server, port: number) =>
  new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, 'localhost', () => resolve()));
const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

interface Fixtures {
  github: FakeGitHub;
  /** 다른 기기를 흉내 내는 새 브라우저 */
  device: () => Promise<Page>;
  page: Page;
}

async function prepare(context: BrowserContext): Promise<void> {
  await context.route('https://www.googletagmanager.com/**', (route) => route.abort());
}

export const test = base.extend<Fixtures, { staticSite: void }>({
  staticSite: [
    async ({}, use) => {
      const server = createServer((request, response) => {
        const path = normalize(decodeURIComponent(new URL(request.url!, SITE).pathname));
        let file = join(site, path);
        if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
        const isFound = existsSync(file);
        response.writeHead(isFound ? 200 : 404, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
        response.end(isFound ? readFileSync(file) : '');
      });
      await listen(server, 4329);
      await use();
      await close(server);
    },
    { scope: 'worker', auto: true },
  ],
  github: async ({}, use) => {
    const github = FakeGitHub.withRealPosts(root);
    const worker = createWorker(github, SITE);
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const result = await worker.fetch(
        new Request(`${WORKER}${request.url}`, {
          method: request.method,
          headers: Object.entries(request.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
          body: body.length > 0 ? body : undefined,
          redirect: 'manual',
        }),
      );
      const headers = Object.fromEntries(result.headers);
      // GitHub 로그인 화면으로 보내는 대신 바로 허용한 것으로 친다. 테스트는 진짜 GitHub에 닿지 않는다.
      if (headers.location?.startsWith('https://github.com/login/oauth/authorize?')) {
        const state = new URL(headers.location).searchParams.get('state')!;
        headers.location = `${WORKER}/auth/callback?code=ok&state=${encodeURIComponent(state)}`;
      }
      response.writeHead(result.status, headers);
      response.end(Buffer.from(await result.arrayBuffer()));
    });
    await listen(server, 8788);
    await use(github);
    await close(server);
  },
  page: async ({ page, context, github: _ }, use) => {
    await prepare(context);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await use(page);
    expect(errors, '화면에서 처리하지 않은 오류').toEqual([]);
  },
  device: async ({ browser, github: _ }, use, info) => {
    const contexts: BrowserContext[] = [];
    await use(async () => {
      const { baseURL, viewport, locale, timezoneId } = info.project.use;
      const context = await browser.newContext({ baseURL, viewport, locale, timezoneId });
      contexts.push(context);
      await prepare(context);
      return context.newPage();
    });
    for (const context of contexts) await context.close();
  },
});

export { expect };

export async function login(page: Page, path = '/write/'): Promise<void> {
  await page.goto(path);
  await page.getByRole('button', { name: 'GitHub로 로그인' }).click();
  await expect(page.getByRole('button', { name: 'GitHub로 로그인' })).toBeHidden();
}

/** SHOTS_DIR을 주면 화면을 그림으로 남긴다. */
export async function shot(page: Page, name: string): Promise<void> {
  if (process.env.SHOTS_DIR) await page.screenshot({ path: join(process.env.SHOTS_DIR, `${name}.png`) });
}
