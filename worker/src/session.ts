import { OWNER_ID } from "./config.ts";
import type { Tokens } from "./github-token.ts";
import { seal, unseal } from "./seal.ts";

export interface Session extends Tokens {
  userId: number;
}

export function sealSession(key: CryptoKey, session: Session): Promise<string> {
  return seal(key, "session", session);
}

/** 봉인이 온전하고 소유자의 것일 때만 세션을 준다. 만료는 부르는 쪽이 판단한다. */
export async function readSession(request: Request, key: CryptoKey): Promise<Session | null> {
  const sealed = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!sealed) return null;
  const session = await unseal<Session>(key, "session", sealed);
  return session?.userId === OWNER_ID ? session : null;
}
