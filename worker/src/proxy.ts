import { REPO_API, USER_AGENT, type Deps, type Secrets } from "./config.ts";
import { fail } from "./http.ts";
import { readSession } from "./session.ts";

const DRAFT = "heads/drafts/[0-9]{8}-[0-9]{6}(?:-[a-z0-9]{4})?";
const SHA = "[0-9a-fA-F]{40}";

/** 여기 없는 요청은 모두 막는다. 경로 전체가 맞아야 하고 '%'나 '..'은 어떤 규칙에도 맞지 않는다. */
const ALLOWED: ReadonlyArray<{ method: string; path: RegExp; query?: string }> = [
  { method: "GET", path: new RegExp(`^git/ref/(?:heads/main|${DRAFT})$`) },
  { method: "GET", path: /^git\/matching-refs\/heads\/drafts\/$/ },
  { method: "GET", path: new RegExp(`^git/(?:commits|trees|blobs)/${SHA}$`) },
  { method: "GET", path: new RegExp(`^git/trees/${SHA}$`), query: "?recursive=1" },
  { method: "POST", path: /^git\/(?:blobs|trees|commits|refs)$/ },
  { method: "PATCH", path: new RegExp(`^git/refs/(?:heads/main|${DRAFT})$`) },
  { method: "DELETE", path: new RegExp(`^git/refs/${DRAFT}$`) },
];

/** 브랜치를 만들거나 옮기는 본문은 sha와 이름만 담는다. 이보다 크면 읽지 않고 거절한다. */
const REF_BODY_LIMIT = 1024;
const SHA_ONLY = new RegExp(`^${SHA}$`);
const DRAFT_REF = new RegExp(`^refs/${DRAFT}$`);

const RESPONSE_HEADERS = ["content-type", "etag", "x-ratelimit-remaining", "x-ratelimit-reset", "retry-after"];

export function isAllowed(method: string, path: string, query: string): boolean {
  return ALLOWED.some((rule) => rule.method === method && rule.path.test(path) && (rule.query ?? "") === query);
}

/** 상한 안의 JSON 객체만 읽는다. 크거나 JSON 객체가 아니면 null */
async function readSmallJson(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > REF_BODY_LIMIT) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    const data: unknown = JSON.parse(text + decoder.decode());
    return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 브랜치를 만들거나 옮기는 요청의 본문을 검사하고, 검사한 값만으로 새로 만든다.
 * 받은 글자를 그대로 보내면 키가 겹친 JSON을 GitHub가 다르게 읽을 수 있다.
 */
async function refBody(request: Request): Promise<string | null> {
  const data = await readSmallJson(request);
  if (!data || typeof data.sha !== "string" || !SHA_ONLY.test(data.sha)) return null;
  if (request.method === "PATCH") {
    return data.force === undefined || data.force === false ? JSON.stringify({ sha: data.sha, force: false }) : null;
  }
  return typeof data.ref === "string" && DRAFT_REF.test(data.ref) ? JSON.stringify({ ref: data.ref, sha: data.sha }) : null;
}

export async function proxy(request: Request, url: URL, secrets: Secrets, deps: Deps): Promise<Response> {
  const path = url.pathname.slice("/gh/".length);
  if (!isAllowed(request.method, path, url.search)) return fail(403, "not_allowed");

  const session = await readSession(request, secrets.sessionKey);
  if (!session) return fail(401, "unauthorized");
  if (session.accessExpiresAt <= deps.now()) return fail(401, "access_expired");

  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${session.accessToken}`,
    "user-agent": USER_AGENT,
    "x-github-api-version": "2022-11-28",
  };
  const contentType = request.headers.get("content-type");
  if (contentType) headers["content-type"] = contentType;

  let body: BodyInit | null = request.body;
  if (request.method === "PATCH" || (request.method === "POST" && path === "git/refs")) {
    body = await refBody(request);
    if (body === null) return fail(403, "not_allowed");
    headers["content-type"] = "application/json";
  }

  let upstream: Response;
  try {
    // 나머지 본문은 읽지 않고 스트림째 넘긴다. 이미지가 커도 CPU 시간을 거의 쓰지 않는다.
    upstream = await deps.fetch(`${REPO_API}/${path}${url.search}`, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
    });
  } catch {
    return fail(502, "upstream");
  }

  const response = new Response(upstream.body, {
    status: upstream.status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
  for (const name of RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) response.headers.set(name, value);
  }
  return response;
}
