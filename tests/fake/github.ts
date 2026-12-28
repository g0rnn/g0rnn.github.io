import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

// 메모리에서 도는 가짜 GitHub. Worker의 handle()에 fetch로 넣어 쓴다.

type Files = Map<string, string>;
interface Commit {
  tree: string;
  parents: string[];
  message: string;
}
export interface Call {
  method: string;
  path: string;
  body: any;
}

const sha1 = (data: string | Buffer) => createHash('sha1').update(data).digest('hex');
const API = 'https://api.github.com/repos/g0rnn/g0rnn.github.io/';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export class FakeGitHub {
  blobs = new Map<string, Buffer>();
  trees = new Map<string, Files>();
  commits = new Map<string, Commit>();
  refs = new Map<string, string>();
  calls: Call[] = [];
  userId = 124599614;
  accessSeconds = 28800;
  /** 지금 쓸 수 있는 토큰 번호. 로그인마다 따로 있고, 갱신하면 이전 번호는 쓸 수 없다. */
  tokens = new Set<number>();
  private lastToken = 0;
  refreshes = 0;
  /** 응답을 바꾸거나 던져서 장애를 흉내 낸다. */
  before: (call: Call) => Response | void | Promise<Response | void> = () => {};
  /** 처리는 끝났지만 응답을 못 받는 경우를 흉내 낸다. */
  after: (call: Call) => void = () => {};

  constructor(files: Record<string, string | Buffer> = {}) {
    const tree: Files = new Map(Object.entries(files).map(([path, content]) => [path, this.blob(content)]));
    this.refs.set('heads/main', this.commit(this.tree(tree), [], '처음'));
  }

  static withRealPosts(root: string): FakeGitHub {
    const files: Record<string, Buffer> = {};
    for (const entry of readdirSync(join(root, 'src/content/blog'), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || entry.name === '.DS_Store') continue;
      const path = join(entry.parentPath, entry.name);
      files[relative(root, path)] = readFileSync(path);
    }
    files['package.json'] = readFileSync(join(root, 'package.json'));
    return new FakeGitHub(files);
  }

  blob(content: string | Buffer): string {
    const bytes = Buffer.from(content as string);
    const sha = sha1(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]));
    this.blobs.set(sha, bytes);
    return sha;
  }

  private tree(files: Files): string {
    const sha = sha1(JSON.stringify([...files].sort()));
    this.trees.set(sha, files);
    return sha;
  }

  private commit(tree: string, parents: string[], message: string): string {
    const sha = sha1(JSON.stringify([tree, parents, message, this.commits.size]));
    this.commits.set(sha, { tree, parents, message });
    return sha;
  }

  /** 다른 곳에서 올린 커밋을 흉내 낸다. */
  push(branch: string, changes: Record<string, string | null>, message = '다른 곳의 커밋'): void {
    const parent = this.refs.get(`heads/${branch}`)!;
    const files = new Map(this.files(branch));
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) files.delete(path);
      else files.set(path, this.blob(content));
    }
    this.refs.set(`heads/${branch}`, this.commit(this.tree(files), [parent], message));
  }

  files(branch: string): Files {
    return this.trees.get(this.head(branch).tree)!;
  }
  head(branch: string): Commit {
    return this.commits.get(this.refs.get(`heads/${branch}`)!)!;
  }
  read(branch: string, path: string): string | undefined {
    const sha = this.files(branch).get(path);
    return sha && this.blobs.get(sha)!.toString('utf8');
  }
  drafts(): string[] {
    return [...this.refs.keys()].filter((ref) => ref.startsWith('heads/drafts/')).map((ref) => ref.slice(6));
  }

  fetch = async (url: string, init: RequestInit): Promise<Response> => {
    if (url === 'https://github.com/login/oauth/access_token') return this.token(new URLSearchParams(String(init.body)));
    const auth = new Headers(init.headers).get('authorization');
    if (url === 'https://api.github.com/user') return json(200, { id: this.userId });
    if (!url.startsWith(API)) throw new Error(`예상하지 못한 주소: ${url}`);
    if (!this.tokens.has(Number(auth?.replace('Bearer access-', '')))) return json(401, { message: 'Bad credentials' });
    const method = init.method ?? 'GET';
    const text = init.body ? await new Response(init.body).text() : '';
    const call: Call = { method, path: url.slice(API.length), body: text ? JSON.parse(text) : undefined };
    this.calls.push(call);
    const replaced = await this.before(call);
    if (replaced) return replaced;
    const response = this.handle(call);
    this.after(call);
    return response;
  };

  issueToken(): number {
    this.lastToken += 1;
    this.tokens.add(this.lastToken);
    return this.lastToken;
  }

  private token(params: URLSearchParams): Response {
    if (params.get('grant_type') === 'refresh_token') {
      const used = Number(params.get('refresh_token')?.replace('refresh-', ''));
      if (!this.tokens.delete(used)) return json(200, { error: 'bad_refresh_token' });
      this.refreshes += 1;
    }
    const token = this.issueToken();
    return json(200, {
      access_token: `access-${token}`,
      refresh_token: `refresh-${token}`,
      expires_in: this.accessSeconds,
      refresh_token_expires_in: 15897600,
    });
  }

  private isAncestor(ancestor: string, sha: string): boolean {
    const queue = [sha];
    while (queue.length > 0) {
      const next = queue.pop()!;
      if (next === ancestor) return true;
      queue.push(...(this.commits.get(next)?.parents ?? []));
    }
    return false;
  }

  private handle({ method, path, body }: Call): Response {
    const [route] = path.split('?');
    const ref = route.replace(/^git\/refs?\//, '');
    const missing = json(404, { message: 'Not Found' });
    if (method === 'GET') {
      if (route.startsWith('git/ref/')) {
        const sha = this.refs.get(ref);
        return sha ? json(200, { ref: `refs/${ref}`, object: { type: 'commit', sha } }) : missing;
      }
      if (route === 'git/matching-refs/heads/drafts/') {
        return json(200, this.drafts().map((name) => ({ ref: `refs/heads/${name}`, object: { type: 'commit', sha: this.refs.get(`heads/${name}`) } })));
      }
      const sha = route.split('/').pop()!;
      if (route.startsWith('git/commits/')) {
        const commit = this.commits.get(sha);
        return commit ? json(200, { sha, message: commit.message, tree: { sha: commit.tree }, parents: commit.parents.map((parent) => ({ sha: parent })) }) : missing;
      }
      if (route.startsWith('git/trees/')) {
        const files = this.trees.get(sha);
        if (!files) return missing;
        const all = [...files].map(([file, blob]) => ({ path: file, mode: '100644', type: 'blob', sha: blob }));
        const folders = [...new Set([...files.keys()].filter((file) => file.includes('/')).map((file) => file.split('/')[0]))];
        const tree = path.endsWith('?recursive=1')
          ? all
          : [...all.filter((item) => !item.path.includes('/')), ...folders.map((folder) => ({ path: folder, mode: '040000', type: 'tree', sha: sha1(folder) }))];
        return json(200, { sha, tree, truncated: false });
      }
      if (route.startsWith('git/blobs/')) {
        const bytes = this.blobs.get(sha);
        // 실제 GitHub처럼 60글자마다 줄을 바꾼다.
        return bytes ? json(200, { sha, encoding: 'base64', content: bytes.toString('base64').replace(/(.{60})/g, '$1\n') }) : missing;
      }
    }
    if (method === 'POST' && route === 'git/blobs') return json(201, { sha: this.blob(Buffer.from(body.content, body.encoding)) });
    if (method === 'POST' && route === 'git/trees') {
      const files = new Map(this.trees.get(body.base_tree));
      for (const { path: file, sha, content } of body.tree) {
        if (sha === undefined) files.set(file, this.blob(content));
        else if (this.blobs.has(sha)) files.set(file, sha);
        else return json(422, { message: 'tree.sha is not a valid blob' });
      }
      return json(201, { sha: this.tree(files) });
    }
    if (method === 'POST' && route === 'git/commits') return json(201, { sha: this.commit(body.tree, body.parents, body.message) });
    if (method === 'POST' && route === 'git/refs') {
      const name = body.ref.replace(/^refs\//, '');
      if (this.refs.has(name)) return json(422, { message: 'Reference already exists' });
      this.refs.set(name, body.sha);
      return json(201, { ref: body.ref });
    }
    if (method === 'PATCH') {
      const current = this.refs.get(ref);
      if (!current) return json(422, { message: 'Reference does not exist' });
      if (!body.force && !this.isAncestor(current, body.sha)) return json(422, { message: 'Update is not a fast forward' });
      this.refs.set(ref, body.sha);
      return json(200, { ref: `refs/${ref}` });
    }
    if (method === 'DELETE') {
      if (!this.refs.delete(ref)) return json(422, { message: 'Reference does not exist' });
      return new Response(null, { status: 204 });
    }
    return missing;
  }
}
