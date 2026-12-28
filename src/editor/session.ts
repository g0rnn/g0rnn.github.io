// 로그인 세션을 localStorage에 두고, 만료되면 탭 하나만 갱신한다.

export const SESSION_KEY = 'gornn.session';
const REFRESH_LOCK = 'gornn.session.refresh';
/** 만료가 이만큼 남으면 미리 갱신한다. */
const REFRESH_MARGIN = 5 * 60 * 1000;

export interface Session {
  session: string;
  expiresAt: number;
}

export type AuthErrorCode = 'forbidden' | 'denied' | 'state' | 'exchange';

/** 다시 로그인해야 한다. */
export class LoginRequired extends Error {
  constructor() {
    super('로그인이 만료되었습니다. 다시 로그인해 주세요.');
  }
}

export class RequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface ClientDeps {
  workerUrl: string;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  /** 같은 이름의 일을 모든 탭에서 한 번에 하나만 한다. */
  lock: <T>(name: string, run: () => Promise<T>) => Promise<T>;
}

export function readSession(storage: ClientDeps['storage']): Session | null {
  try {
    const value = JSON.parse(storage.getItem(SESSION_KEY) ?? 'null');
    return typeof value?.session === 'string' && typeof value.expiresAt === 'number' ? value : null;
  } catch {
    return null;
  }
}

/** 로그인하고 돌아온 주소의 해시를 읽는다. */
export function parseLoginHash(hash: string): { session: Session } | { error: AuthErrorCode } | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const session = params.get('session');
  const expiresAt = Number(params.get('expires_at'));
  if (session && Number.isFinite(expiresAt)) return { session: { session, expiresAt } };
  const error = params.get('auth_error');
  if (error === null) return null;
  return { error: error === 'forbidden' || error === 'denied' || error === 'state' ? error : 'exchange' };
}

export class EditorClient {
  private readonly deps: ClientDeps;
  constructor(deps: ClientDeps) {
    this.deps = deps;
  }

  private drop(used: Session): Session | null {
    // 다른 탭이 그사이 갱신했으면 버리지 않고 새 세션을 쓴다.
    const current = readSession(this.deps.storage);
    if (current && current.session !== used.session) return current;
    this.deps.storage.removeItem(SESSION_KEY);
    return null;
  }

  private refresh(stale: Session): Promise<Session> {
    return this.deps.lock(REFRESH_LOCK, async () => {
      const current = readSession(this.deps.storage);
      if (!current) throw new LoginRequired();
      if (current.session !== stale.session) return current;

      const response = await this.send('POST', '/auth/refresh', current);
      const code = response.headers.get('x-editor-error');
      if (response.status === 401 && (code === 'session_expired' || code === 'unauthorized')) {
        const other = this.drop(current);
        if (other) return other;
        throw new LoginRequired();
      }
      if (!response.ok) throw await toError(response);
      const next = (await response.json()) as Session;
      this.deps.storage.setItem(SESSION_KEY, JSON.stringify({ session: next.session, expiresAt: next.expiresAt }));
      return next;
    });
  }

  private async send(method: string, path: string, session: Session, body?: unknown): Promise<Response> {
    try {
      // Worker가 허용하는 요청 헤더는 이 둘뿐이다.
      const headers: Record<string, string> = { authorization: `Bearer ${session.session}` };
      if (body !== undefined) headers['content-type'] = 'application/json';
      return await this.deps.fetch(`${this.deps.workerUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'omit',
        cache: 'no-store',
      });
    } catch {
      throw new RequestError(0, 'network', '네트워크에 연결하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.');
    }
  }

  /** GitHub API를 부른다. 성공한 응답과 404, 409, 422는 돌려주고 나머지는 오류로 던진다. */
  async github(method: string, path: string, body?: unknown): Promise<Response> {
    let session = readSession(this.deps.storage);
    if (!session) throw new LoginRequired();
    if (session.expiresAt - this.deps.now() < REFRESH_MARGIN) session = await this.refresh(session);

    for (let attempt = 0; ; attempt += 1) {
      const response = await this.send(method, `/gh/${path}`, session, body);
      if (response.status !== 401) {
        if (response.ok || [404, 409, 422].includes(response.status)) return response;
        throw await toError(response);
      }
      if (response.headers.get('x-editor-error') === 'unauthorized') {
        const other = this.drop(session);
        if (!other || attempt > 0) throw new LoginRequired();
        session = other;
        continue;
      }
      // access가 만료됐거나 GitHub가 토큰을 거절했다. 한 번 갱신해 본다.
      if (attempt > 0) throw new LoginRequired();
      session = await this.refresh(session);
    }
  }
}

export async function toError(response: Response): Promise<RequestError> {
  const { status } = response;
  const code = response.headers.get('x-editor-error') ?? 'github';
  const retryAfter = response.headers.get('retry-after');
  const isLimited =
    status === 429 || (status === 403 && (retryAfter !== null || response.headers.get('x-ratelimit-remaining') === '0'));
  if (isLimited) return new RequestError(status, 'rate_limited', 'GitHub 요청 한도에 걸렸습니다. 잠시 뒤에 다시 시도해 주세요.');
  if (code === 'misconfigured') return new RequestError(status, code, '로그인 서버의 설정이 잘못되었습니다.');
  if (status >= 500) return new RequestError(status, code, 'GitHub나 로그인 서버가 응답하지 않습니다. 잠시 뒤에 다시 시도해 주세요.');
  if (code === 'github') {
    const detail = await response.json().then((data) => String(data?.message ?? ''), () => '');
    if (status === 413) return new RequestError(status, code, '파일이 너무 커서 저장하지 못했습니다.');
    return new RequestError(status, code, `GitHub가 요청을 거절했습니다(${status}${detail ? `, ${detail}` : ''}).`);
  }
  return new RequestError(status, code, `로그인 서버가 요청을 거절했습니다(${status}, ${code}).`);
}
