import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePost } from '../../src/editor/frontmatter.ts';
import { blobSha, Git } from '../../src/editor/git.ts';
import {
  cleanUpDraft,
  DraftConflict,
  InvalidPost,
  listDrafts,
  listPosts,
  mainFiles,
  newDoc,
  openDraft,
  openPost,
  publish,
  saveDraft,
  SourceConflict,
  type EditorDoc,
} from '../../src/editor/repo.ts';
import { EditorClient, LoginRequired, parseLoginHash, readSession, RequestError, SESSION_KEY } from '../../src/editor/session.ts';
import { FakeGitHub } from '../fake/github.ts';
import { createWorker, WORKER } from '../fake/worker.ts';

const ORIGIN = 'https://g0rnn.github.io';
const NOW = new Date('2026-12-28T06:33:10Z');
const OLD_POST = '---\ntitle: 옛 글\ndescription: 설명\nslug: old-post\ndate: 2025-01-02\ntags: [Java]\nkeywords: [Java]\n---\n\n본문\n';
const OLD_PATH = 'src/content/blog/2025-01-01-old/index.mdx';
const persist = async () => {};
const cache = () => {
  const map = new Map<string, unknown>();
  return { get: async (key: string) => map.get(key), set: async (key: string, value: unknown) => void map.set(key, value) };
};

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

/** 이름이 같은 일을 차례로 돌리는 Web Locks 대역. 여러 탭이 함께 쓴다. */
function sharedLock() {
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(_name: string, run: () => Promise<T>): Promise<T> => {
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  };
}

async function setup(options: { expiresIn?: number } = {}) {
  const github = new FakeGitHub({ [OLD_PATH]: OLD_POST, 'src/content/blog/2025-01-01-old/a.png': 'png', 'README.md': '소개' });
  const worker = createWorker(github, ORIGIN);
  const storage = memoryStorage();
  const lock = sharedLock();
  storage.setItem(SESSION_KEY, JSON.stringify(await worker.session(options.expiresIn)));
  const network = { isDown: false };
  const tab = () =>
    new EditorClient({
      workerUrl: WORKER,
      storage,
      now: Date.now,
      lock,
      fetch: async (url, init) => {
        if (network.isDown) throw new TypeError('Failed to fetch');
        // 브라우저가 preflight에서 막는 헤더를 붙이지 않는지 확인한다.
        for (const name of Object.keys(init.headers as object)) assert.ok(['authorization', 'content-type'].includes(name), name);
        const request = new Request(url, { ...init, headers: { ...(init.headers as object), origin: ORIGIN } });
        const response = await worker.fetch(request);
        assert.notEqual(response.headers.get('x-editor-error'), 'not_allowed', `${init.method} ${url}`);
        return response;
      },
    });
  const client = tab();
  const git = new Git((method, path, body) => client.github(method, path, body));
  const openOld = async (): Promise<EditorDoc> => {
    const { files } = await mainFiles(git);
    return openPost(git, files, (await listPosts(git, cache(), files))[0], 'local');
  };
  return { github, worker, storage, network, tab, client, git, openOld };
}

function written(slug = 'new-post'): EditorDoc {
  const doc = newDoc('local');
  doc.meta = { title: '새 글: "하나"', description: '설명', slug, date: '', tags: ['Java'], keywords: [] };
  doc.body = '본문\n\n![그림](./image-1.png)\n';
  doc.images = [
    { name: 'image-1.png', blob: new Blob([new Uint8Array([1, 2, 3, 255])]) },
    { name: 'image-2.png', blob: new Blob(['안 쓰는 그림']) },
  ];
  return doc;
}
const inputOf = (doc: EditorDoc, usedImages = ['image-1.png'], now = NOW) => ({ meta: { ...doc.meta }, usedImages, now });

test('임시저장하고 다른 기기에서 그대로 불러와 발행한다', async () => {
  const { github, git } = await setup();
  const before = new Map(github.files('main'));
  const doc = written();
  await saveDraft(git, doc, NOW, persist);
  assert.deepEqual(github.drafts(), ['drafts/20261228-153310']);
  assert.deepEqual(github.files('main'), before, '임시저장은 main을 건드리지 않는다');
  const info = JSON.parse(github.read('drafts/20261228-153310', '.draft.json')!);
  assert.equal(info.title, doc.meta.title);
  assert.equal(info.kind, 'new');

  const [draft] = await listDrafts(git, cache());
  const other = await openDraft(git, draft.id, 'other');
  assert.deepEqual(other.meta, doc.meta);
  assert.equal(other.body, doc.body);
  assert.deepEqual(other.images.map((image) => image.name).sort(), ['image-1.png', 'image-2.png']);
  const image = other.images.find(({ name }) => name === 'image-1.png')!;
  assert.deepEqual([...(await git.bytes(image.sha!))], [1, 2, 3, 255]);

  other.body += '\n더 씀\n';
  await saveDraft(git, other, NOW, persist);
  assert.equal(github.head('drafts/20261228-153310').parents.length, 1);

  const mainBefore = github.refs.get('heads/main');
  const result = await publish(git, cache(), other, inputOf(other), persist);
  assert.deepEqual(result, { slug: 'new-post', changed: true, draft: 'deleted' });
  assert.deepEqual(github.drafts(), []);
  assert.deepEqual(github.head('main').parents, [mainBefore], '커밋 하나만 얹는다');
  const added = [...github.files('main').keys()].filter((path) => !before.has(path)).sort();
  assert.deepEqual(added, ['src/content/blog/2026-12-28-new-post/image-1.png', 'src/content/blog/2026-12-28-new-post/index.md']);
  for (const [path, sha] of before) assert.equal(github.files('main').get(path), sha, path);
  const { meta, body } = parsePost(github.read('main', added[1])!);
  assert.deepEqual(meta, { ...doc.meta, date: '2026-12-28', keywords: ['Java'] });
  assert.equal(body, other.body);
});

test('브랜치를 옮길 때는 언제나 force: false를 보낸다', async () => {
  const { github, git } = await setup();
  const doc = written();
  await saveDraft(git, doc, NOW, persist);
  doc.body += '더';
  await saveDraft(git, doc, NOW, persist);
  await publish(git, cache(), doc, inputOf(doc), persist);
  const patches = github.calls.filter(({ method }) => method === 'PATCH');
  assert.equal(patches.length, 2);
  for (const { body } of patches) assert.strictEqual(body.force, false);
});

test('기존 글은 폴더, 형식, 주소, 날짜와 고치지 않은 줄을 지킨다', async () => {
  const { github, git, openOld } = await setup();
  const doc = await openOld();
  doc.body = '고친 본문\n';
  doc.meta = { ...doc.meta, slug: 'changed', date: '2030-01-01' };
  const result = await publish(git, cache(), doc, inputOf(doc, []), persist);
  assert.equal(result.slug, 'old-post');
  assert.equal(github.read('main', OLD_PATH), OLD_POST.replace('본문', '고친 본문'));
  assert.equal(github.files('main').size, 3);
});

test('발행하는 사이 main이 움직이면 새 main 위에 다시 만든다', async () => {
  const { github, git } = await setup();
  let moved = 0;
  github.before = ({ method, path }) => {
    if (method === 'PATCH' && path === 'git/refs/heads/main' && moved++ < 2) github.push('main', { 'README.md': `소개 ${moved}` });
  };
  const doc = written();
  const result = await publish(git, cache(), doc, inputOf(doc), persist);
  assert.equal(result.changed, true);
  assert.equal(github.read('main', 'README.md'), '소개 2');
  assert.ok(github.files('main').has('src/content/blog/2026-12-28-new-post/index.md'));
});

test('main이 움직이지 않았는데 거절되면 되풀이하지 않는다', async () => {
  const { github, git } = await setup();
  github.before = ({ method }) => (method === 'PATCH' ? Response.json({ message: 'Protected branch' }, { status: 422 }) : undefined);
  const doc = written();
  await assert.rejects(publish(git, cache(), doc, inputOf(doc), persist), /거절/);
  assert.equal(github.calls.filter(({ method }) => method === 'PATCH').length, 1);
});

test('수정 중에 원본이 바뀌면 덮어쓰지 않고, 고른 뒤에만 덮어쓴다', async () => {
  const { github, git, openOld } = await setup();
  const doc = await openOld();
  doc.body = '내 글\n';
  // 커밋을 만든 뒤에 원본이 바뀌는 가장 늦은 경우
  let once = true;
  github.before = ({ method }) => {
    if (method === 'PATCH' && once) {
      once = false;
      github.push('main', { [OLD_PATH]: OLD_POST.replace('본문', '남의 글') });
    }
  };
  const conflict = await publish(git, cache(), doc, inputOf(doc, []), persist).catch((error) => error);
  assert.ok(conflict instanceof SourceConflict);
  assert.match(conflict.text!, /남의 글/);
  assert.match(github.read('main', OLD_PATH)!, /남의 글/);
  assert.equal(doc.body, '내 글\n');
  doc.baseSha = conflict.sha;
  await publish(git, cache(), doc, inputOf(doc, []), persist);
  assert.match(github.read('main', OLD_PATH)!, /내 글/);

  const deleted = await openOld();
  deleted.body = '또';
  github.push('main', { [OLD_PATH]: null });
  const gone = await publish(git, cache(), deleted, inputOf(deleted, []), persist).catch((error) => error);
  assert.ok(gone instanceof SourceConflict);
  assert.equal(gone.sha, null);
});

test('주소가 겹치거나 예약된 이름이면 발행하지 않는다', async () => {
  const { github, git } = await setup();
  const main = github.refs.get('heads/main');
  for (const slug of ['old-post', 'write', '한글', '']) {
    const doc = written(slug);
    await assert.rejects(publish(git, cache(), doc, inputOf(doc), persist), InvalidPost);
  }
  assert.equal(github.refs.get('heads/main'), main);
});

test('새 글의 날짜를 고르면 폴더와 frontmatter가 그 날짜를 쓴다', async () => {
  const { github, git } = await setup();
  const doc = written();
  doc.meta.date = '2026-02-03';
  await saveDraft(git, doc, NOW, persist);
  const opened = await openDraft(git, doc.draft!.id, 'other');
  assert.equal(opened.meta.date, '2026-02-03');
  await publish(git, cache(), opened, inputOf(opened), persist);
  assert.match(github.read('main', 'src/content/blog/2026-02-03-new-post/index.md')!, /\ndate: 2026-02-03\n/);
  for (const date of ['2026-02-30', '26-1-1', '2026-13-01', '어제']) {
    const wrong = written('other-post');
    wrong.meta.date = date;
    await assert.rejects(publish(git, cache(), wrong, inputOf(wrong), persist), InvalidPost, date);
  }
});

test('발행이 끝나면 발행한 글을 고치는 상태가 된다', async () => {
  const { github, git } = await setup();
  const doc = written();
  await publish(git, cache(), doc, inputOf(doc), persist);
  doc.body += '\n발행한 뒤에 더 씀\n';
  await publish(git, cache(), doc, inputOf(doc), persist);
  assert.match(github.read('main', 'src/content/blog/2026-12-28-new-post/index.md')!, /더 씀/);
  assert.equal([...github.files('main').keys()].filter((path) => path.endsWith('/index.md')).length, 1);
});

test('main 반영 뒤 임시글 삭제만 실패하면 발행 성공으로 알린다', async () => {
  const { github, git } = await setup();
  const doc = written();
  await saveDraft(git, doc, NOW, persist);
  github.before = ({ method }) => (method === 'DELETE' ? new Response('{}', { status: 500 }) : undefined);
  assert.deepEqual(await publish(git, cache(), doc, inputOf(doc), persist), { slug: 'new-post', changed: true, draft: 'failed' });
  assert.equal(github.drafts().length, 1);
  github.before = () => {};
  assert.equal(await cleanUpDraft(git, doc), 'deleted');
});

test('다른 기기에서 더 저장한 임시글은 덮어쓰거나 지우지 않는다', async () => {
  const { github, git } = await setup();
  const mine = written();
  await saveDraft(git, mine, NOW, persist);
  const theirs = await openDraft(git, mine.draft!.id, 'other');
  theirs.body = '다른 기기에서 씀\n';
  await saveDraft(git, theirs, NOW, persist);
  mine.body = '내가 씀\n';
  const conflict = await saveDraft(git, mine, NOW, persist).catch((error) => error);
  assert.ok(conflict instanceof DraftConflict);
  assert.equal(conflict.head, theirs.draft!.head);
  const result = await publish(git, cache(), mine, inputOf(mine), persist);
  assert.equal(result.draft, 'changed');
  assert.equal(github.drafts().length, 1);
  await git.remove(github.drafts()[0]);
  const gone = await saveDraft(git, theirs, NOW, persist).catch((error) => error);
  assert.ok(gone instanceof DraftConflict && gone.head === null);
});

test('같은 초에 만든 임시글은 이름을 나눈다', async () => {
  const { github, git } = await setup();
  await saveDraft(git, written(), NOW, persist);
  await saveDraft(git, written(), NOW, persist);
  assert.equal(github.drafts().length, 2);
  assert.match(github.drafts()[1], /^drafts\/20261228-153310-[a-z0-9]{4}$/);
  assert.equal((await listDrafts(git, cache())).length, 2);
});

for (const step of ['git/blobs', 'git/trees', 'git/commits', 'PATCH', 'after PATCH']) {
  test(`발행 중 ${step}에서 끊겨도 다시 누르면 한 번만 발행된다`, async () => {
    const { github, git } = await setup();
    const doc = written();
    let isBroken = true;
    const hits = ({ method, path }: { method: string; path: string }) =>
      isBroken && (step.includes('PATCH') ? method === 'PATCH' : method === 'POST' && path === step);
    if (step.startsWith('after')) {
      github.after = (call) => {
        if (hits(call)) throw new Error('끊김');
      };
    } else {
      github.before = (call) => {
        if (hits(call)) throw new Error('끊김');
      };
    }
    const error = await publish(git, cache(), doc, inputOf(doc), persist).catch((caught) => caught);
    assert.ok(error instanceof RequestError, String(error));
    assert.equal(doc.meta.title, '새 글: "하나"');
    isBroken = false;
    // 자정을 넘겨 다시 눌러도 같은 글로 알아본다.
    const later = new Date(NOW.getTime() + 86400_000);
    const result = await publish(git, cache(), doc, inputOf(doc, ['image-1.png'], later), persist);
    assert.equal(result.changed, true);
    assert.equal([...github.files('main').keys()].filter((path) => path.endsWith('/index.md')).length, 1);
    assert.equal(github.head('main').parents.length, 1);
    assert.deepEqual(github.commits.get(github.head('main').parents[0])!.parents, [], '커밋은 하나만 늘어난다');
  });
}

test('임시저장 응답만 못 받아도 브랜치가 두 개가 되지 않는다', async () => {
  const { github, git } = await setup();
  const doc = written();
  let isBroken = true;
  github.after = ({ method, path }) => {
    if (isBroken && ((method === 'POST' && path === 'git/refs') || method === 'PATCH')) throw new Error('끊김');
  };
  await assert.rejects(saveDraft(git, doc, NOW, persist), RequestError);
  isBroken = false;
  await saveDraft(git, doc, new Date(NOW.getTime() + 60_000), persist);
  isBroken = true;
  doc.body += '더';
  await assert.rejects(saveDraft(git, doc, NOW, persist), RequestError);
  isBroken = false;
  await saveDraft(git, doc, NOW, persist);
  assert.equal(github.drafts().length, 1);
});

test('탭 여러 개가 함께 만료돼도 한 번만 갱신한다', async () => {
  const { github, storage, tab } = await setup({ expiresIn: 1000 });
  const responses = await Promise.all([tab(), tab(), tab()].map((client) => client.github('GET', 'git/ref/heads/main')));
  assert.ok(responses.every((response) => response.ok));
  assert.equal(github.refreshes, 1);
  assert.ok(readSession(storage)!.expiresAt > Date.now() + 3600_000);
});

test('만료 시각을 잘못 알고 있어도 access_expired를 받으면 갱신하고 다시 보낸다', async () => {
  const { github, storage, worker, client } = await setup();
  const { session } = await worker.session(-1000);
  storage.setItem(SESSION_KEY, JSON.stringify({ session, expiresAt: Date.now() + 3600_000 }));
  assert.ok((await client.github('GET', 'git/ref/heads/main')).ok);
  assert.equal(github.refreshes, 1);
});

test('갱신이 거절되면 세션을 버리고, 일시 장애면 지킨다', async () => {
  const { github, storage, network, client } = await setup({ expiresIn: 1000 });
  network.isDown = true;
  await assert.rejects(client.github('GET', 'git/ref/heads/main'), RequestError);
  assert.ok(readSession(storage));
  network.isDown = false;
  const realFetch = github.fetch;
  github.fetch = async () => new Response('<html>', { status: 503 }); // Worker는 502 upstream을 준다.
  await assert.rejects(client.github('GET', 'git/ref/heads/main'), RequestError);
  assert.ok(readSession(storage));
  github.fetch = realFetch;
  github.tokens.clear();
  await assert.rejects(client.github('GET', 'git/ref/heads/main'), LoginRequired);
  assert.equal(readSession(storage), null);
});

test('GitHub나 Worker의 일시 오류에서는 세션을 지킨다', async () => {
  const { github, storage, client } = await setup();
  for (const status of [403, 429, 500, 502]) {
    github.before = () => new Response('{}', { status });
    await assert.rejects(client.github('GET', 'git/ref/heads/main'), RequestError);
    assert.ok(readSession(storage), String(status));
  }
});

test('봉인이 틀린 세션은 버리되 다른 탭이 바꿔 둔 세션은 쓴다', async () => {
  const { storage, worker, client } = await setup();
  const good = JSON.stringify(await worker.session());
  storage.setItem(SESSION_KEY, JSON.stringify({ session: 'broken', expiresAt: Date.now() + 3600_000 }));
  const pending = client.github('GET', 'git/ref/heads/main');
  storage.setItem(SESSION_KEY, good);
  assert.ok((await pending).ok);
  storage.setItem(SESSION_KEY, JSON.stringify({ session: 'broken', expiresAt: Date.now() + 3600_000 }));
  await assert.rejects(client.github('GET', 'git/ref/heads/main'), LoginRequired);
  assert.equal(readSession(storage), null);
});

test('로그인하고 돌아온 해시를 읽는다', () => {
  assert.deepEqual(parseLoginHash('#session=a-b_c&expires_at=123'), { session: { session: 'a-b_c', expiresAt: 123 } });
  assert.deepEqual(parseLoginHash('#auth_error=forbidden'), { error: 'forbidden' });
  assert.deepEqual(parseLoginHash('#auth_error=<b>'), { error: 'exchange' });
  assert.equal(parseLoginHash('#제목'), null);
});

test('blob sha는 git과 같다', async () => {
  assert.equal(await blobSha('hello\n'), 'ce013625030ba8dba906f756967f9e9ca394464a');
});
