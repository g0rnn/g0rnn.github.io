import assert from "node:assert/strict";
import { test } from "node:test";
import { isAllowed } from "../src/proxy.ts";
import { api, fakeGitHub, NOW, send, session, SHA, SITE } from "./helpers.ts";

const REPO = "https://api.github.com/repos/g0rnn/g0rnn.github.io";
const DRAFT = "heads/drafts/20261228-153000";

test("허용 목록의 모든 항목이 저장소 경로로 전달된다", async () => {
  const allowed = [
    ["GET", "git/ref/heads/main"], ["GET", `git/ref/${DRAFT}`], ["GET", `git/ref/${DRAFT}-a1b2`],
    ["GET", "git/matching-refs/heads/drafts/"], ["GET", `git/commits/${SHA}`], ["GET", `git/trees/${SHA}`],
    ["GET", `git/trees/${SHA}?recursive=1`], ["GET", `git/blobs/${SHA}`],
    ["POST", "git/blobs"], ["POST", "git/trees"], ["POST", "git/commits"], ["POST", "git/refs"],
    ["PATCH", "git/refs/heads/main"], ["PATCH", `git/refs/${DRAFT}`],
    ["DELETE", `git/refs/${DRAFT}`], ["DELETE", `git/refs/${DRAFT}-a1b2`],
  ] as const;
  const token = await session();
  for (const [method, path] of allowed) {
    const github = fakeGitHub(Response.json({ ok: true }));
    const body = method === "POST" || method === "PATCH" ? JSON.stringify({ ref: `refs/${DRAFT}`, sha: SHA }) : undefined;
    const response = await send(api(`/gh/${path}`, { method, token, body }), github);
    assert.equal(response.status, 200, `${method} ${path}`);
    assert.equal(github.calls[0]!.url, `${REPO}/${path}`);
    assert.equal(github.calls[0]!.init.method, method);
    assert.equal(new Headers(github.calls[0]!.init.headers).get("authorization"), "Bearer ghu_old");
  }
});

test("허용 목록 밖의 요청과 우회 시도는 403이고 GitHub에 닿지 않는다", async () => {
  const denied = [
    ["DELETE", "git/refs/heads/main"], ["DELETE", `git/refs/${DRAFT}/../../main`], ["DELETE", `git/refs/${DRAFT}/%2e%2e/%2e%2e/main`],
    ["DELETE", `git/refs/${DRAFT}%2f..%2f..%2fmain`], ["DELETE", "git/refs/heads/drafts/"], ["DELETE", "git/refs/heads//main"],
    ["DELETE", "git/refs/heads/drafts/main"], ["DELETE", "git/refs/heads/%6dain"], ["DELETE", `git/refs/${DRAFT}?x=1`],
    ["PATCH", "git/refs/heads/other"], ["PATCH", "git/refs/heads/main/"], ["PATCH", "git/refs/tags/v1"],
    ["GET", "git/ref/heads/drafts/20261228-153000-ABCD"], ["GET", "git/ref/heads/drafts/2026-1"], ["GET", "git/ref/heads/other"],
    ["GET", `git/ref/${DRAFT}%0a`], ["GET", "git/matching-refs/heads/"], ["GET", "git/matching-refs/heads/drafts"],
    ["GET", "git//ref/heads/main"], ["GET", "/git/ref/heads/main"], ["GET", "git/ref%2fheads/main"], ["GET", "git\\ref\\heads\\other"],
    ["GET", `git/blobs/${SHA}0`], ["GET", "git/blobs/main"], ["GET", `git/trees/${SHA}?recursive=2`],
    ["GET", `git/trees/${SHA}?recursive=1&x=1`], ["GET", `git/blobs/${SHA}?recursive=1`],
    ["GET", "../../../user"], ["GET", "contents/README.md"], ["GET", "actions/workflows/deploy.yml/runs"], ["GET", ""],
    ["PUT", "contents/README.md"], ["POST", "git/tags"], ["POST", "git/refs/heads/main"], ["PUT", "git/refs/heads/main"],
    ["HEAD", "git/ref/heads/main"],
  ] as const;
  const token = await session();
  for (const [method, path] of denied) {
    const github = fakeGitHub();
    const response = await send(api(`/gh/${path}`, { method, token }), github);
    // `..`은 URL을 해석할 때 /gh/ 밖으로 나가기도 한다. 그때는 404다.
    assert.ok(response.status === 403 || (path.startsWith("..") && response.status === 404), `${method} ${path}`);
    assert.equal(github.calls.length, 0);
  }
  // URL 해석을 거치지 않은 문자열로도 규칙 자체가 막는지 본다.
  for (const path of ["git/refs/heads/drafts/../main", `git/refs/${DRAFT}/../../main`, "git/refs/heads/main", `git/refs/${DRAFT}\n`]) {
    assert.equal(isAllowed("DELETE", path, ""), false, path);
  }
});

test("브랜치를 만들고 옮기는 요청은 검사한 값으로만 다시 만들어 보낸다", async () => {
  const token = await session();
  const cases = [
    ["PATCH", "git/refs/heads/main", `{"sha":"${SHA}"}`, { sha: SHA, force: false }],
    ["PATCH", `git/refs/${DRAFT}`, `{"sha":"${SHA}","force":false,"extra":1}`, { sha: SHA, force: false }],
    // 키가 겹치면 읽는 쪽마다 다르게 고를 수 있다. 검사한 값만 나가야 한다.
    ["PATCH", "git/refs/heads/main", `{"sha":"${SHA}","force":true,"force":false}`, { sha: SHA, force: false }],
    ["POST", "git/refs", `{"ref":"refs/${DRAFT}-a1b2","sha":"${SHA}","force":true}`, { ref: `refs/${DRAFT}-a1b2`, sha: SHA }],
    ["POST", "git/refs", `{"ref":"refs/heads/main","ref":"refs/${DRAFT}","sha":"${SHA}"}`, { ref: `refs/${DRAFT}`, sha: SHA }],
  ] as const;
  for (const [method, path, body, expected] of cases) {
    const github = fakeGitHub(Response.json({ ok: true }));
    const response = await send(api(`/gh/${path}`, { method, token, body }), github);
    assert.equal(response.status, 200, body);
    assert.equal(github.calls[0]!.init.body, JSON.stringify(expected));
    assert.equal(new Headers(github.calls[0]!.init.headers).get("content-type"), "application/json");
  }
});

test("강제로 옮기거나 임시글이 아닌 브랜치를 만드는 요청은 403이고 GitHub에 닿지 않는다", async () => {
  const token = await session();
  const patch = [
    undefined, "", "{", "null", "[]", '"x"', "{}", `{"sha":"${SHA}","force":true}`, `{"sha":"${SHA}","force":"false"}`,
    `{"sha":"${SHA}","force":null}`, `{"sha":"${SHA}","force":0}`, '{"sha":"main"}', `{"sha":"${SHA}0"}`, `{"sha":["${SHA}"]}`,
    `{"sha":"${SHA}\\n"}`, `{"sha":"${SHA}","pad":"${"x".repeat(5000)}"}`,
  ];
  const post = [
    undefined, "{}", `{"sha":"${SHA}"}`, `{"ref":"refs/${DRAFT}"}`, `{"ref":"refs/${DRAFT}","sha":"x"}`,
    ...["refs/heads/main", "refs/heads/evil", "refs/tags/v1", DRAFT, `refs/${DRAFT}/x`, `refs/${DRAFT}/../main`, `refs/${DRAFT}\n`, " refs/heads/drafts/", "refs/heads/drafts/x"].map(
      (ref) => JSON.stringify({ ref, sha: SHA }),
    ),
    JSON.stringify({ ref: [`refs/${DRAFT}`], sha: SHA }),
  ];
  const requests = [
    ...patch.map((body) => ["PATCH", "git/refs/heads/main", body] as const),
    ...patch.map((body) => ["PATCH", `git/refs/${DRAFT}`, body] as const),
    ...post.map((body) => ["POST", "git/refs", body] as const),
  ];
  for (const [method, path, body] of requests) {
    const github = fakeGitHub();
    const response = await send(api(`/gh/${path}`, { method, token, body }), github);
    assert.equal(response.status, 403, `${method} ${path} ${body}`);
    assert.equal(response.headers.get("x-editor-error"), "not_allowed");
    assert.equal(github.calls.length, 0);
  }
});

test("끝나지 않는 본문은 상한을 넘는 순간 거절한다", async () => {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(1024).fill(32));
    },
  });
  const github = fakeGitHub();
  const response = await send(api("/gh/git/refs/heads/main", { method: "PATCH", token: await session(), body: body as unknown as BodyInit }), github);
  assert.equal(response.status, 403);
  assert.ok(pulled < 20);
  assert.equal(github.calls.length, 0);
});

test("세션이 없거나 변조됐거나 남의 것이거나 만료되면 401", async () => {
  const good = await session();
  const flip = (index: number) => good.slice(0, index) + (good[index] === "A" ? "B" : "A") + good.slice(index + 1);
  const cases = [
    [undefined, "unauthorized"], ["", "unauthorized"], ["x", "unauthorized"], ["%%%", "unauthorized"],
    [flip(0), "unauthorized"], [flip(40), "unauthorized"], [good.slice(0, -4), "unauthorized"],
    [await session({ userId: 1 }), "unauthorized"], [await session({ accessExpiresAt: NOW }), "access_expired"],
  ] as const;
  for (const [token, error] of cases) {
    const github = fakeGitHub();
    const response = await send(api("/gh/git/ref/heads/main", { token }), github);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("x-editor-error"), error);
    assert.deepEqual(await response.json(), { error });
    assert.equal(github.calls.length, 0);
  }
});

test("GitHub의 상태와 본문은 그대로, 헤더는 정한 것만 돌려준다", async () => {
  const github = fakeGitHub(
    new Response('{"message":"Bad credentials"}', {
      status: 401,
      headers: {
        "content-type": "application/json", etag: '"e"', "x-ratelimit-remaining": "9", "x-ratelimit-reset": "1",
        "retry-after": "3", "set-cookie": "a=b", "x-github-request-id": "id", "access-control-allow-origin": "*",
      },
    }),
  );
  const response = await send(api("/gh/git/ref/heads/main", { token: await session(), headers: { cookie: "a=b" } }), github);
  assert.equal(response.status, 401);
  assert.equal(await response.text(), '{"message":"Bad credentials"}');
  assert.deepEqual([...response.headers.keys()].sort(), [
    "access-control-allow-origin", "access-control-expose-headers", "cache-control", "content-type", "etag",
    "retry-after", "vary", "x-content-type-options", "x-ratelimit-remaining", "x-ratelimit-reset",
  ]);
  assert.equal(response.headers.get("access-control-allow-origin"), SITE);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.ok(!new Headers(github.calls[0]!.init.headers).has("cookie"));
});

test("삭제 성공(204)과 연결 실패(502)", async () => {
  const token = await session();
  const request = () => api(`/gh/git/refs/${DRAFT}`, { method: "DELETE", token });
  assert.equal((await send(request(), fakeGitHub(new Response(null, { status: 204 })))).status, 204);
  const failed = await send(request(), fakeGitHub(new Error("ghu_old leaked")));
  assert.deepEqual([failed.status, await failed.text()], [502, '{"error":"upstream"}']);
});

test("CORS: 허용 origin에만 답하고 credentials는 열지 않는다", async () => {
  const token = await session();
  for (const origin of [null, "null", "https://evil.example", `${SITE}.evil.example`, "http://g0rnn.github.io", "http://localhost:4321"]) {
    for (const method of ["GET", "OPTIONS"]) {
      const response = await send(api("/gh/git/ref/heads/main", { method, token, origin }));
      assert.equal(response.status, 403, `${method} ${origin}`);
      assert.equal(response.headers.get("access-control-allow-origin"), null);
      assert.equal(response.headers.get("vary"), "Origin");
    }
  }
  for (const path of ["/gh/git/blobs", "/auth/refresh"]) {
    const response = await send(api(path, { method: "OPTIONS" }));
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), SITE);
    assert.equal(response.headers.get("vary"), "Origin");
    assert.equal(response.headers.get("access-control-allow-credentials"), null);
    assert.equal(response.headers.get("access-control-allow-methods"), "GET, POST, PATCH, DELETE");
    assert.equal(response.headers.get("access-control-allow-headers"), "authorization, content-type");
  }
  const error = await send(api("/gh/git/ref/heads/main"));
  assert.equal(error.headers.get("access-control-allow-origin"), SITE);
  assert.match(error.headers.get("access-control-expose-headers")!, /x-editor-error/);
});

test("본문을 모으지 않고 양방향으로 흘려보낸다", async () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const token = await session();

  // 요청: 끝나지 않은 본문인데도 GitHub 호출이 시작되고, 받은 스트림에서 첫 조각이 읽힌다.
  let upload!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (controller) => void (upload = controller) });
  let download!: ReadableStreamDefaultController<Uint8Array>;
  const reply = new ReadableStream<Uint8Array>({ start: (controller) => void (download = controller) });
  const github = fakeGitHub(new Response(reply as unknown as BodyInit, { status: 201 }));
  const request = api("/gh/git/blobs", { method: "POST", token, body: body as unknown as BodyInit });
  const response = await send(request, github);
  assert.equal(response.status, 201);
  const sent = (github.calls[0]!.init.body as ReadableStream<Uint8Array>).getReader();
  upload.enqueue(encode("first"));
  assert.deepEqual((await sent.read()).value, encode("first"));

  // 응답: GitHub가 아직 다 보내지 않았는데도 첫 조각이 먼저 도착한다.
  const received = response.body!.getReader();
  download.enqueue(encode("part"));
  assert.deepEqual((await received.read()).value, encode("part"));
  upload.close();
  download.close();
  assert.equal((await received.read()).done, true);
});
