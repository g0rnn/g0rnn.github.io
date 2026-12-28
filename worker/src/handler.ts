import { callback, login, refresh } from "./auth.ts";
import { ConfigError, readAllowedOrigins, readSecrets, type Deps, type Env } from "./config.ts";
import { fail, preflight, withCors } from "./http.ts";
import { proxy } from "./proxy.ts";

export async function handle(request: Request, env: Env, deps: Deps): Promise<Response> {
  return guard(async () => {
    const url = new URL(request.url);
    const origins = readAllowedOrigins(env);

    // 화면 이동으로 들어오는 두 경로. 다른 출처의 코드가 응답을 읽을 일이 없어 CORS를 열지 않는다.
    if (url.pathname === "/auth/login" || url.pathname === "/auth/callback") {
      if (request.method !== "GET") return fail(405, "method_not_allowed");
      const secrets = await readSecrets(env);
      return url.pathname === "/auth/login"
        ? login(url, origins, secrets, deps)
        : callback(request, url, origins, secrets, deps);
    }

    const isRefresh = url.pathname === "/auth/refresh";
    if (!isRefresh && !url.pathname.startsWith("/gh/")) return fail(404, "not_found");

    const origin = request.headers.get("origin");
    if (!origin || !origins.includes(origin)) {
      const denied = fail(403, "origin_not_allowed");
      denied.headers.set("vary", "Origin");
      return denied;
    }
    if (request.method === "OPTIONS") return withCors(preflight(), origin);

    // 오류 응답에도 CORS 헤더가 붙어야 편집기가 오류 코드를 읽을 수 있다.
    const response = await guard(async () => {
      const secrets = await readSecrets(env);
      if (!isRefresh) return proxy(request, url, secrets, deps);
      return request.method === "POST" ? refresh(request, secrets, deps) : fail(405, "method_not_allowed");
    });
    return withCors(response, origin);
  });
}

/** 예외 내용에는 토큰이나 코드가 섞일 수 있어 기록하지도 돌려주지도 않는다. */
async function guard(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    return error instanceof ConfigError ? fail(500, "misconfigured") : fail(500, "internal");
  }
}
