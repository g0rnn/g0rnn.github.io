import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { seal, unseal } from "../src/seal.ts";
import type { Session } from "../src/session.ts";
import { api, env, fakeGitHub, key, NOW, OWNER, send, session, SITE, TOKENS, WORKER } from "./helpers.ts";

const loginUrl = (returnTo: string) => `${WORKER}/auth/login?return_to=${encodeURIComponent(returnTo)}`;

async function startLogin() {
  const response = await send(new Request(loginUrl(`${SITE}/write/`)));
  assert.equal(response.status, 302);
  const setCookie = response.headers.get("set-cookie")!;
  const authorize = new URL(response.headers.get("location")!);
  return { setCookie, cookie: setCookie.split(";")[0]!, authorize, state: authorize.searchParams.get("state")! };
}

function callback(params: Record<string, string>, cookie?: string): Request {
  return new Request(`${WORKER}/auth/callback?${new URLSearchParams(params)}`, { headers: cookie ? { cookie } : {} });
}

function result(response: Response) {
  assert.equal(response.status, 302);
  assert.match(response.headers.get("set-cookie")!, /^gornn_login=; .*Max-Age=0/);
  const [base, hash] = response.headers.get("location")!.split("#");
  assert.equal(base, `${SITE}/write/`);
  return Object.fromEntries(new URLSearchParams(hash));
}

const user = (id: number) => Response.json({ id, login: "whoever" });

test("정상 로그인: PKCE와 state를 거쳐 봉인된 세션을 돌려준다", async () => {
  const { setCookie, cookie, authorize, state } = await startLogin();
  assert.equal(authorize.origin + authorize.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(authorize.searchParams.get("client_id"), "Iv23lipgJb1trHAaf4k0");
  assert.equal(authorize.searchParams.get("redirect_uri"), `${WORKER}/auth/callback`);
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
  for (const attribute of ["HttpOnly", "Secure", "SameSite=Lax", "Max-Age=600"]) {
    assert.ok(setCookie.includes(attribute), attribute);
  }
  assert.ok(!setCookie.includes(state));

  const github = fakeGitHub(Response.json(TOKENS), user(OWNER));
  const response = await send(callback({ code: "the-code", state }, `other=1; ${cookie}`), github);
  const hash = result(response);
  assert.deepEqual(Object.keys(hash).sort(), ["expires_at", "session"]);
  assert.equal(hash.expires_at, String(NOW + 28800_000));
  assert.deepEqual(await unseal<Session>(key, "session", hash.session!), {
    accessToken: "ghu_new",
    refreshToken: "ghr_new",
    accessExpiresAt: NOW + 28800_000,
    refreshExpiresAt: NOW + 15897600_000,
    userId: OWNER,
  });

  const exchange = new URLSearchParams(github.calls[0]!.init.body as string);
  assert.equal(github.calls[0]!.url, "https://github.com/login/oauth/access_token");
  assert.equal(exchange.get("code"), "the-code");
  assert.equal(exchange.get("client_secret"), env.GITHUB_CLIENT_SECRET);
  const challenge = createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url");
  assert.equal(authorize.searchParams.get("code_challenge"), challenge);
  assert.equal(new Headers(github.calls[1]!.init.headers).get("authorization"), "Bearer ghu_new");
});

test("다른 계정: forbidden이고 토큰을 넘기지 않는다", async () => {
  const { cookie, state } = await startLogin();
  const response = await send(callback({ code: "c", state }, cookie), fakeGitHub(Response.json(TOKENS), user(1)));
  assert.deepEqual(result(response), { auth_error: "forbidden" });
  assert.ok(!JSON.stringify([...response.headers]).includes("ghu_"));
});

test("state 불일치, 쿠키 없음, 쿠키 만료는 GitHub를 부르지 않고 state 오류", async () => {
  const { cookie, state } = await startLogin();
  const github = fakeGitHub();
  assert.deepEqual(result(await send(callback({ code: "c", state: "wrong" }, cookie), github)), { auth_error: "state" });
  assert.deepEqual(result(await send(callback({ code: "c" }, cookie), github)), { auth_error: "state" });
  assert.deepEqual(result(await send(callback({ code: "c", state }), github)), { auth_error: "state" });
  const late = await send(callback({ code: "c", state }, cookie), github, { now: NOW + 600_000 });
  assert.deepEqual(result(late), { auth_error: "state" });
  assert.equal(github.calls.length, 0);
});

test("사용자가 거부하면 denied, 코드 교환이나 사용자 조회가 실패하면 exchange", async () => {
  const { cookie, state } = await startLogin();
  assert.deepEqual(result(await send(callback({ error: "access_denied", state }, cookie))), { auth_error: "denied" });
  const failures = [
    fakeGitHub(Response.json({ error: "bad_verification_code" })),
    fakeGitHub(new Error("network ghu_secret")),
    fakeGitHub(new Response("<html>", { status: 503 })),
    fakeGitHub(Response.json({ access_token: "ghu_no_expiry" })),
    fakeGitHub(Response.json(TOKENS), new Response("{}", { status: 500 })),
  ];
  for (const github of failures) {
    assert.deepEqual(result(await send(callback({ code: "c", state }, cookie), github)), { auth_error: "exchange" });
  }
});

test("return_to는 허용 origin의 /write/와 글자까지 같아야 한다", async () => {
  const bad = [
    "", "/write/", "https://evil.example/write/", `${SITE}/write`, `${SITE}/write/?a=1`, `${SITE}/write/#x`,
    `${SITE}/`, `${SITE}/write/../x/`, `${SITE}//write/`, `${SITE}.evil.example/write/`, `${SITE}@evil.example/write/`,
    `${SITE}:443/write/`, "http://g0rnn.github.io/write/", "https://G0RNN.github.io/write/", "http://localhost:4321/write/",
    `${SITE}\\@evil.example/write/`, ` ${SITE}/write/`, `${SITE}/write/\n`, "javascript:alert(1)",
  ];
  for (const returnTo of bad) {
    const response = await send(new Request(loginUrl(returnTo)));
    assert.equal(response.status, 400, returnTo);
    assert.equal(response.headers.get("location"), null);
  }
  assert.equal((await send(new Request(`${WORKER}/auth/login`))).status, 400);
  const twice = `${loginUrl(`${SITE}/write/`)}&return_to=https://evil.example/write/`;
  assert.equal((await send(new Request(twice))).status, 400);
});

test("세션을 로그인 쿠키로, 로그인 쿠키를 세션으로 쓸 수 없다", async () => {
  const pending = { state: "s", verifier: "v", returnTo: "https://evil.example/", expiresAt: NOW + 1000 };
  const asCookie = `gornn_login=${await seal(key, "session", pending)}`;
  assert.deepEqual(result(await send(callback({ code: "c", state: "s" }, asCookie))), { auth_error: "state" });

  const value = { accessToken: "a", refreshToken: "r", accessExpiresAt: NOW + 1, refreshExpiresAt: NOW + 1, userId: OWNER };
  const token = await seal(key, "login", value);
  assert.equal((await send(api("/gh/git/ref/heads/main", { token }))).status, 401);
  assert.equal((await send(api("/auth/refresh", { method: "POST", token }))).status, 401);
});

const refresh = (token: string) => api("/auth/refresh", { method: "POST", token });

test("refresh 성공: access가 만료됐어도 새 세션을 준다", async () => {
  const github = fakeGitHub(Response.json(TOKENS));
  const response = await send(refresh(await session({ accessExpiresAt: NOW - 1 })), github);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = (await response.json()) as { session: string; expiresAt: number };
  assert.deepEqual(Object.keys(body).sort(), ["expiresAt", "session"]);
  assert.equal(body.expiresAt, NOW + 28800_000);
  assert.equal((await unseal<Session>(key, "session", body.session))?.refreshToken, "ghr_new");
  const form = new URLSearchParams(github.calls[0]!.init.body as string);
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("refresh_token"), "ghr_old");
});

test("refresh 거절은 401, 일시 장애는 502, client secret 오류는 500", async () => {
  const cases = [
    [Response.json({ error: "bad_refresh_token" }), 401, "session_expired"],
    [new Error("network"), 502, "upstream"],
    [new Response("<html>", { status: 503 }), 502, "upstream"],
    [Response.json({}, { status: 500 }), 502, "upstream"],
    [Response.json({ error: "something_new" }), 502, "upstream"],
    [Response.json({ error: "incorrect_client_credentials" }), 500, "misconfigured"],
  ] as const;
  for (const [reply, status, error] of cases) {
    const response = await send(refresh(await session()), fakeGitHub(reply));
    assert.equal(response.status, status);
    assert.equal(response.headers.get("x-editor-error"), error);
    assert.deepEqual(await response.json(), { error });
  }
  const expired = await send(refresh(await session({ refreshExpiresAt: NOW })));
  assert.deepEqual([expired.status, await expired.json()], [401, { error: "session_expired" }]);
  assert.equal((await send(refresh("broken"))).status, 401);
  assert.equal((await send(api("/auth/refresh", { token: await session() }))).status, 405);
});

test("설정이 없거나 틀리면 500이고 값은 드러나지 않는다", async () => {
  const short = Buffer.alloc(16, 9).toString("base64");
  const broken = [
    { ...env, GITHUB_CLIENT_SECRET: undefined },
    { ...env, GITHUB_CLIENT_SECRET: "" },
    { ...env, SESSION_KEY: undefined },
    { ...env, SESSION_KEY: short },
    { ...env, SESSION_KEY: Buffer.alloc(33, 9).toString("base64") },
    { ...env, SESSION_KEY: "not base64!" },
    { ...env, ALLOWED_ORIGINS: undefined },
    { ...env, ALLOWED_ORIGINS: `${SITE}/` },
    { ...env, ALLOWED_ORIGINS: "*" },
  ];
  const token = await session();
  for (const config of broken) {
    for (const request of [new Request(loginUrl(`${SITE}/write/`)), callback({ code: "c", state: "s" }), refresh(token), api("/gh/git/ref/heads/main", { token })]) {
      const response = await send(request, fakeGitHub(), { env: config });
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: "misconfigured" });
    }
  }
});
