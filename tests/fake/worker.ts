import type { FakeGitHub } from './github.ts';
import { handle } from '../../worker/src/handler.ts';
import { readSecrets, type Env } from '../../worker/src/config.ts';
import { sealSession } from '../../worker/src/session.ts';

// 진짜 Worker 코드에 가짜 GitHub를 끼운다. 규격이 어긋나면 여기서 바로 드러난다.

export const WORKER = 'http://localhost:8788';

export function createWorker(github: FakeGitHub, origin: string, now: () => number = Date.now) {
  const env: Env = {
    ALLOWED_ORIGINS: origin,
    GITHUB_CLIENT_SECRET: 'test-secret',
    SESSION_KEY: Buffer.alloc(32, 7).toString('base64'),
  };
  return {
    fetch: (request: Request) => handle(request, env, { fetch: (url, init) => github.fetch(url, init), now }),
    /** 로그인을 마친 세션 */
    async session(expiresIn = 8 * 3600_000): Promise<{ session: string; expiresAt: number }> {
      const { sessionKey } = await readSecrets(env);
      const token = github.issueToken();
      const expiresAt = now() + expiresIn;
      const session = await sealSession(sessionKey, {
        accessToken: `access-${token}`,
        refreshToken: `refresh-${token}`,
        accessExpiresAt: expiresAt,
        refreshExpiresAt: now() + 180 * 86400_000,
        userId: 124599614,
      });
      return { session, expiresAt };
    },
  };
}
