import { toError } from './session.ts';

// GitHub의 Git Data API로 커밋을 만드는 얇은 층.

export type Send = (method: string, path: string, body?: unknown) => Promise<Response>;

export interface Change {
  path: string;
  /** 새 내용. sha를 주면 이미 올린 blob을 쓴다. */
  content?: string;
  sha?: string;
}

export type Files = Map<string, string>;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64.replace(/\s/g, '')), (char) => char.charCodeAt(0));
}

/** git이 매기는 것과 같은 blob sha */
export async function blobSha(content: string | Uint8Array): Promise<string> {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(header.length + bytes.length);
  all.set(header);
  all.set(bytes, header.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export class Git {
  private readonly send: Send;
  constructor(send: Send) {
    this.send = send;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.send(method, path, body);
    if (!response.ok) throw await toError(response);
    return (await response.json()) as T;
  }

  async head(branch: string): Promise<string | null> {
    const response = await this.send('GET', `git/ref/heads/${branch}`);
    if (response.status === 404) return null;
    if (!response.ok) throw await toError(response);
    return ((await response.json()) as { object: { sha: string } }).object.sha;
  }

  async mainHead(): Promise<string> {
    const sha = await this.head('main');
    if (!sha) throw new Error('main 브랜치를 찾을 수 없습니다.');
    return sha;
  }

  async draftHeads(): Promise<{ id: string; sha: string }[]> {
    const refs = await this.json<{ ref: string; object: { sha: string } }[]>('GET', 'git/matching-refs/heads/drafts/');
    return refs
      .map(({ ref, object }) => ({ id: ref.replace('refs/heads/drafts/', ''), sha: object.sha }))
      .filter(({ id }) => /^\d{8}-\d{6}(-[a-z0-9]{4})?$/.test(id));
  }

  async treeOf(commit: string): Promise<string> {
    return (await this.json<{ tree: { sha: string } }>('GET', `git/commits/${commit}`)).tree.sha;
  }

  async files(tree: string, recursive = true): Promise<Files> {
    const data = await this.json<{ truncated: boolean; tree: { path: string; type: string; sha: string }[] }>(
      'GET',
      `git/trees/${tree}${recursive ? '?recursive=1' : ''}`,
    );
    // 목록이 잘리면 원본이 바뀌었는지 판단할 수 없다.
    if (data.truncated) throw new Error('저장소 파일 목록이 너무 커서 다 읽지 못했습니다.');
    return new Map(data.tree.filter((item) => item.type === 'blob').map((item) => [item.path, item.sha]));
  }

  async bytes(sha: string): Promise<Uint8Array<ArrayBuffer>> {
    return base64ToBytes((await this.json<{ content: string }>('GET', `git/blobs/${sha}`)).content);
  }

  async text(sha: string): Promise<string> {
    // BOM도 원문의 일부이므로 남긴다.
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await this.bytes(sha));
  }

  async upload(bytes: Uint8Array): Promise<string> {
    return (await this.json<{ sha: string }>('POST', 'git/blobs', { content: bytesToBase64(bytes), encoding: 'base64' })).sha;
  }

  async commit(parent: string, baseTree: string, changes: Change[], message: string): Promise<string> {
    const tree = changes.map(({ path, content, sha }) => ({
      path,
      mode: '100644',
      type: 'blob',
      ...(sha === undefined ? { content } : { sha }),
    }));
    const created = await this.json<{ sha: string }>('POST', 'git/trees', { base_tree: baseTree, tree });
    return (await this.json<{ sha: string }>('POST', 'git/commits', { message, tree: created.sha, parents: [parent] })).sha;
  }

  /** 브랜치를 앞으로만 옮긴다. 그사이 다른 커밋이 올라왔으면 false. */
  async advance(branch: string, sha: string): Promise<boolean> {
    const response = await this.send('PATCH', `git/refs/heads/${branch}`, { sha, force: false });
    if (response.ok) return true;
    if (response.status === 422 || response.status === 409 || response.status === 404) return false;
    throw await toError(response);
  }

  /** 이미 있는 이름이면 false */
  async create(branch: string, sha: string): Promise<boolean> {
    const response = await this.send('POST', 'git/refs', { ref: `refs/heads/${branch}`, sha });
    if (response.ok) return true;
    if (response.status === 422) return false;
    throw await toError(response);
  }

  async remove(branch: string): Promise<void> {
    const response = await this.send('DELETE', `git/refs/heads/${branch}`);
    // 이미 없으면 지운 것과 같다.
    if (response.ok || response.status === 404) return;
    if (response.status === 422 && (await this.head(branch)) === null) return;
    throw await toError(response);
  }
}
