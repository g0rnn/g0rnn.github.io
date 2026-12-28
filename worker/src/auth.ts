import { CLIENT_ID, OWNER_ID, USER_AGENT, type Deps, type Secrets } from "./config.ts";
import { requestTokens } from "./github-token.ts";
import { fail, json } from "./http.ts";
import { randomToken, seal, toBase64Url, unseal } from "./seal.ts";
import { readSession, sealSession } from "./session.ts";

const COOKIE = "gornn_login";
const LOGIN_TTL_SECONDS = 600;

interface PendingLogin {
  state: string;
  verifier: string;
  returnTo: string;
  expiresAt: number;
}

type AuthError = "forbidden" | "denied" | "state" | "exchange";

const editorUrl = (origin: string) => `${origin}/write/`;

function cookie(value: string, maxAge: number): string {
  return `${COOKIE}=${value}; Path=/auth/callback; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function redirect(location: string, setCookie: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "set-cookie": setCookie,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

export async function login(url: URL, origins: string[], secrets: Secrets, deps: Deps): Promise<Response> {
  const requested = url.searchParams.getAll("return_to");
  const returnTo = requested[0];
  // 주소를 해석하지 않고 문자열을 통째로 비교한다. 해석 차이를 노린 우회가 끼어들 틈이 없다.
  if (requested.length !== 1 || !returnTo || !origins.map(editorUrl).includes(returnTo)) {
    return fail(400, "invalid_return_to");
  }

  const pending: PendingLogin = {
    state: randomToken(),
    verifier: randomToken(),
    returnTo,
    expiresAt: deps.now() + LOGIN_TTL_SECONDS * 1000,
  };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pending.verifier));
  const authorize = new URL("https://github.com/login/oauth/authorize");
  authorize.search = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: `${url.origin}/auth/callback`,
    state: pending.state,
    code_challenge: toBase64Url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    allow_signup: "false",
  }).toString();
  return redirect(authorize.href, cookie(await seal(secrets.sessionKey, "login", pending), LOGIN_TTL_SECONDS));
}

export async function callback(
  request: Request,
  url: URL,
  origins: [string, ...string[]],
  secrets: Secrets,
  deps: Deps,
): Promise<Response> {
  const pending = await readPendingLogin(request, secrets.sessionKey);
  const returnTo = pending?.returnTo ?? editorUrl(origins[0]);
  const finish = (hash: Record<string, string>) =>
    redirect(`${returnTo}#${new URLSearchParams(hash)}`, cookie("", 0));
  const failWith = (auth_error: AuthError) => finish({ auth_error });

  if (!pending || pending.expiresAt <= deps.now() || url.searchParams.get("state") !== pending.state) {
    return failWith("state");
  }
  if (url.searchParams.get("error") === "access_denied") return failWith("denied");
  const code = url.searchParams.get("code");
  if (!code) return failWith("exchange");

  const result = await requestTokens(deps, secrets.clientSecret, {
    code,
    code_verifier: pending.verifier,
    redirect_uri: `${url.origin}/auth/callback`,
  });
  if (!result.ok) return failWith("exchange");

  const userId = await fetchUserId(deps, result.tokens.accessToken);
  if (userId === null) return failWith("exchange");
  if (userId !== OWNER_ID) return failWith("forbidden");

  return finish({
    session: await sealSession(secrets.sessionKey, { ...result.tokens, userId }),
    expires_at: String(result.tokens.accessExpiresAt),
  });
}

async function readPendingLogin(request: Request, key: CryptoKey): Promise<PendingLogin | null> {
  const value = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  return value ? unseal<PendingLogin>(key, "login", value) : null;
}

async function fetchUserId(deps: Deps, accessToken: string): Promise<number | null> {
  try {
    const response = await deps.fetch("https://api.github.com/user", {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": USER_AGENT,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const user = (await response.json()) as { id?: unknown } | null;
    return typeof user?.id === "number" ? user.id : null;
  } catch {
    return null;
  }
}

export async function refresh(request: Request, secrets: Secrets, deps: Deps): Promise<Response> {
  const session = await readSession(request, secrets.sessionKey);
  if (!session) return fail(401, "unauthorized");
  if (session.refreshExpiresAt <= deps.now()) return fail(401, "session_expired");

  const result = await requestTokens(deps, secrets.clientSecret, {
    grant_type: "refresh_token",
    refresh_token: session.refreshToken,
  });
  if (!result.ok) {
    // 세션이 정말 끝난 경우에만 401을 준다. 나머지는 편집기가 세션을 지키고 다시 시도할 수 있다.
    if (result.reason === "rejected") return fail(401, "session_expired");
    return result.reason === "credentials" ? fail(500, "misconfigured") : fail(502, "upstream");
  }
  return json(200, {
    session: await sealSession(secrets.sessionKey, { ...result.tokens, userId: session.userId }),
    expiresAt: result.tokens.accessExpiresAt,
  });
}
