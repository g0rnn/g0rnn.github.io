export interface Env {
  ALLOWED_ORIGINS?: string;
  GITHUB_CLIENT_SECRET?: string;
  SESSION_KEY?: string;
}

/** 외부와 닿는 부분. 테스트에서 가짜로 바꾼다. */
export interface Deps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
}

export interface Secrets {
  clientSecret: string;
  sessionKey: CryptoKey;
}

export const CLIENT_ID = "Iv23lipgJb1trHAaf4k0";
export const OWNER_ID = 124599614;
export const REPO_API = "https://api.github.com/repos/g0rnn/g0rnn.github.io";
export const USER_AGENT = "gornn-editor";

/** 설정이 잘못됐다는 사실만 알린다. 값은 메시지에 넣지 않는다. */
export class ConfigError extends Error {}

export function readAllowedOrigins(env: Env): [string, ...string[]] {
  const [first, ...rest] = (env.ALLOWED_ORIGINS ?? "").split(",").map((item) => item.trim());
  if (!first || ![first, ...rest].every(isOrigin)) throw new ConfigError("ALLOWED_ORIGINS");
  return [first, ...rest];
}

function isOrigin(value: string): boolean {
  return /^https?:\/\//.test(value) && URL.canParse(value) && new URL(value).origin === value;
}

export async function readSecrets(env: Env): Promise<Secrets> {
  if (!env.GITHUB_CLIENT_SECRET) throw new ConfigError("GITHUB_CLIENT_SECRET");
  // 32바이트를 base64로 적으면 언제나 43글자와 '=' 하나다.
  if (!/^[A-Za-z0-9+/]{43}=$/.test(env.SESSION_KEY ?? "")) throw new ConfigError("SESSION_KEY");
  const raw = Uint8Array.from(atob(env.SESSION_KEY!), (char) => char.charCodeAt(0));
  const sessionKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  return { clientSecret: env.GITHUB_CLIENT_SECRET, sessionKey };
}
