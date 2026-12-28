import { CLIENT_ID, USER_AGENT, type Deps } from "./config.ts";

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  refreshExpiresAt: number;
}

export type TokenResult =
  | { ok: true; tokens: Tokens }
  /** rejected: 코드나 refresh token을 거절, credentials: client secret이 틀림, upstream: 일시 장애나 알 수 없는 응답 */
  | { ok: false; reason: "rejected" | "credentials" | "upstream" };

export async function requestTokens(
  deps: Deps,
  clientSecret: string,
  grant: Record<string, string>,
): Promise<TokenResult> {
  const requestedAt = deps.now();
  let data: Record<string, unknown> | null;
  try {
    const response = await deps.fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": USER_AGENT,
      },
      body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: clientSecret, ...grant }).toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    data = (await response.json()) as Record<string, unknown> | null;
  } catch {
    return { ok: false, reason: "upstream" };
  }

  // GitHub는 거절도 상태 200에 error 필드로 알리므로 상태 코드가 아니라 본문으로 판정한다.
  switch (data?.error) {
    case undefined:
      break;
    case "bad_refresh_token":
    case "bad_verification_code":
      return { ok: false, reason: "rejected" };
    case "incorrect_client_credentials":
      return { ok: false, reason: "credentials" };
    default:
      return { ok: false, reason: "upstream" };
  }

  const { access_token, refresh_token, expires_in, refresh_token_expires_in } = data ?? {};
  if (
    typeof access_token !== "string" ||
    typeof refresh_token !== "string" ||
    typeof expires_in !== "number" ||
    typeof refresh_token_expires_in !== "number"
  ) {
    return { ok: false, reason: "upstream" };
  }
  return {
    ok: true,
    tokens: {
      accessToken: access_token,
      refreshToken: refresh_token,
      accessExpiresAt: requestedAt + expires_in * 1000,
      refreshExpiresAt: requestedAt + refresh_token_expires_in * 1000,
    },
  };
}
