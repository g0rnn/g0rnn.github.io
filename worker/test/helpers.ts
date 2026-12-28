import type { Env } from "../src/config.ts";
import { handle } from "../src/handler.ts";
import { sealSession, type Session } from "../src/session.ts";

export const WORKER = "https://gornn-editor.gyunh01.workers.dev";
export const SITE = "https://g0rnn.github.io";
export const OWNER = 124599614;
export const NOW = 1_800_000_000_000;
export const SHA = "0123456789abcdef0123456789abcdef01234567";

const rawKey = new Uint8Array(32).fill(7);
export const env: Env = {
  ALLOWED_ORIGINS: SITE,
  GITHUB_CLIENT_SECRET: "test-client-secret",
  SESSION_KEY: Buffer.from(rawKey).toString("base64"),
};
export const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt", "decrypt"]);

export const TOKENS = {
  access_token: "ghu_new",
  refresh_token: "ghr_new",
  expires_in: 28800,
  refresh_token_expires_in: 15897600,
  scope: "",
  token_type: "bearer",
};

export interface Call {
  url: string;
  init: RequestInit;
}

/** 요청을 순서대로 기록하고 준비한 응답을 차례로 준다. 준비하지 않은 요청이 나가면 테스트가 깨진다. */
export function fakeGitHub(...replies: Array<Response | Error>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const reply = replies.shift();
    if (!reply) throw new Error(`예상하지 못한 요청: ${url}`);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { calls, fetch };
}

export function send(
  request: Request,
  github = fakeGitHub(),
  options: { env?: Env; now?: number } = {},
): Promise<Response> {
  return handle(request, options.env ?? env, { fetch: github.fetch, now: () => options.now ?? NOW });
}

export function session(overrides: Partial<Session> = {}): Promise<string> {
  return sealSession(key, {
    accessToken: "ghu_old",
    refreshToken: "ghr_old",
    accessExpiresAt: NOW + 1000,
    refreshExpiresAt: NOW + 100_000,
    userId: OWNER,
    ...overrides,
  });
}

export function api(
  path: string,
  options: { method?: string; token?: string; origin?: string | null; body?: BodyInit; headers?: Record<string, string> } = {},
): Request {
  const headers = new Headers(options.headers);
  if (options.token !== undefined) headers.set("authorization", `Bearer ${options.token}`);
  if (options.origin !== null) headers.set("origin", options.origin ?? SITE);
  // duplex는 Node의 fetch가 스트림 본문에 요구하는 값이다.
  const init = { method: options.method ?? "GET", headers, body: options.body, duplex: "half" };
  return new Request(`${WORKER}${path}`, init as RequestInit);
}
