export type ErrorCode =
  | "unauthorized"
  | "access_expired"
  | "session_expired"
  | "upstream"
  | "not_allowed"
  | "origin_not_allowed"
  | "invalid_return_to"
  | "method_not_allowed"
  | "not_found"
  | "misconfigured"
  | "internal";

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

/** Worker가 직접 낸 오류. x-editor-error가 있으면 GitHub가 낸 오류가 아니다. */
export function fail(status: number, code: ErrorCode): Response {
  return json(status, { error: code }, { "x-editor-error": code });
}

export function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-methods": "GET, POST, PATCH, DELETE",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-max-age": "7200",
    },
  });
}

export function withCors(response: Response, origin: string): Response {
  response.headers.set("access-control-allow-origin", origin);
  response.headers.set(
    "access-control-expose-headers",
    "etag, x-ratelimit-remaining, x-ratelimit-reset, retry-after, x-editor-error",
  );
  response.headers.set("vary", "Origin");
  return response;
}
