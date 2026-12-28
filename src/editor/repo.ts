import { parsePost, serializePost, type PostMeta } from './frontmatter.ts';
import { blobSha, type Change, type Files, Git } from './git.ts';
import { isImageFile } from './image-files.ts';
import { BLOG_DIR, draftId, isDate, kstDate, slugError } from './rules.ts';

// 임시저장, 불러오기, 발행. 화면을 모르고, 쓰던 글을 지우지 않는다.

export interface DocImage {
  /** 글 폴더 안의 파일 이름 */
  name: string;
  /** 저장소에 올라간 blob. 없으면 아직 올리지 않은 이미지다. */
  sha?: string;
  blob?: Blob;
}

export interface EditorDoc {
  /** 이 브라우저의 자동 저장 키 */
  localId: string;
  kind: 'new' | 'edit';
  /** 새 글은 발행할 때 정한다. */
  folder: string | null;
  file: 'index.md' | 'index.mdx';
  /** 고치기 전 파일 원문. 새 글이면 빈 문자열 */
  original: string;
  /** 고치기 시작할 때 main에 있던 원본 */
  baseSha: string | null;
  meta: PostMeta;
  body: string;
  images: DocImage[];
  draft: { id: string; head: string } | null;
  /** 브랜치를 옮기기 직전에 적어 둔다. 응답을 못 받았을 때 반영됐는지 확인하는 데 쓴다. */
  pendingDraft?: { id: string; head: string };
  pendingPublish?: { path: string; sha: string; text: string };
}

/** 다른 기기에서 임시글을 더 저장했거나(head) 지웠다(null). */
export class DraftConflict extends Error {
  readonly head: string | null;
  constructor(head: string | null) {
    super('다른 곳에서 이 임시글을 바꿨습니다.');
    this.head = head;
  }
}

/** 수정하는 동안 main의 원본이 바뀌었거나(sha) 없어졌다(null). */
export class SourceConflict extends Error {
  readonly sha: string | null;
  readonly text: string | null;
  constructor(sha: string | null, text: string | null) {
    super('수정하는 동안 사이트에 있는 글이 바뀌었습니다.');
    this.sha = sha;
    this.text = text;
  }
}

export class InvalidPost extends Error {}

export interface PostSummary {
  path: string;
  folder: string;
  file: EditorDoc['file'];
  sha: string;
  meta: PostMeta;
}

export interface DraftFile {
  version: 1;
  title: string;
  kind: EditorDoc['kind'];
  folder: string;
  file: EditorDoc['file'];
  baseSha: string | null;
  savedAt: string;
}

export interface DraftSummary {
  id: string;
  head: string;
  /** .draft.json을 읽지 못하면 null */
  info: DraftFile | null;
}

export interface Cache {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export type Persist = () => Promise<void>;

export const isMdx = (doc: Pick<EditorDoc, 'file'>): boolean => doc.file === 'index.mdx';
export const renderFile = (doc: EditorDoc, meta = doc.meta): string => serializePost(doc.original, meta, doc.body);

async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await run(items[index]);
      }
    }),
  );
  return results;
}

async function cached<T>(cache: Cache, key: string, load: () => Promise<T>): Promise<T> {
  const hit = await cache.get(key).catch(() => undefined);
  if (hit !== undefined) return hit as T;
  const value = await load();
  await cache.set(key, value).catch(() => undefined);
  return value;
}

export async function mainFiles(git: Git): Promise<{ head: string; tree: string; files: Files }> {
  const head = await git.mainHead();
  const tree = await git.treeOf(head);
  return { head, tree, files: await git.files(tree) };
}

export async function listPosts(git: Git, cache: Cache, files: Files): Promise<PostSummary[]> {
  const found = [...files].flatMap(([path, sha]) => {
    const match = new RegExp(`^${BLOG_DIR}/(.+)/(index\\.mdx?)$`).exec(path);
    return match ? [{ path, sha, folder: match[1], file: match[2] as EditorDoc['file'] }] : [];
  });
  const posts = await mapLimit(found, 6, async (post) => {
    const meta = await cached(cache, `meta:${post.sha}`, async () => {
      const text = await git.text(post.sha);
      try {
        return parsePost(text).meta;
      } catch {
        return { title: post.folder, description: '', slug: '', date: '', tags: [], keywords: [] };
      }
    });
    return { ...post, meta };
  });
  return posts.sort((a, b) => b.meta.date.localeCompare(a.meta.date) || a.path.localeCompare(b.path));
}

export async function listDrafts(git: Git, cache: Cache): Promise<DraftSummary[]> {
  const drafts = await mapLimit(await git.draftHeads(), 4, async ({ id, sha }) => ({
    id,
    head: sha,
    info: await cached(cache, `draft:${sha}`, () => readDraftFile(git, sha)),
  }));
  return drafts.sort((a, b) => (b.info?.savedAt ?? '').localeCompare(a.info?.savedAt ?? ''));
}

async function readDraftFile(git: Git, commit: string): Promise<DraftFile | null> {
  const sha = (await git.files(await git.treeOf(commit), false)).get('.draft.json');
  if (!sha) return null;
  const text = await git.text(sha);
  try {
    const data = JSON.parse(text) as DraftFile;
    const isValid =
      data.version === 1 &&
      (data.kind === 'new' || data.kind === 'edit') &&
      (data.file === 'index.md' || data.file === 'index.mdx') &&
      typeof data.folder === 'string' &&
      typeof data.title === 'string';
    return isValid ? data : null;
  } catch {
    return null;
  }
}

function folderImages(files: Files, folder: string): DocImage[] {
  const prefix = `${BLOG_DIR}/${folder}/`;
  return [...files]
    .filter(([path]) => path.startsWith(prefix) && isImageFile(path))
    .map(([path, sha]) => ({ name: path.slice(prefix.length), sha }));
}

export function newDoc(localId: string): EditorDoc {
  return {
    localId,
    kind: 'new',
    folder: null,
    file: 'index.md',
    original: '',
    baseSha: null,
    meta: { title: '', description: '', slug: '', date: '', tags: [], keywords: [] },
    body: '',
    images: [],
    draft: null,
  };
}

export async function openPost(git: Git, files: Files, post: PostSummary, localId: string): Promise<EditorDoc> {
  const original = await git.text(post.sha);
  return {
    ...newDoc(localId),
    ...parsePost(original),
    kind: 'edit',
    folder: post.folder,
    file: post.file,
    original,
    baseSha: post.sha,
    images: folderImages(files, post.folder),
  };
}

export async function openDraft(git: Git, id: string, localId: string): Promise<EditorDoc> {
  const head = await git.head(`drafts/${id}`);
  if (!head) throw new InvalidPost('이 임시글은 이미 발행했거나 지웠습니다.');
  const info = await readDraftFile(git, head);
  const files = await git.files(await git.treeOf(head));
  const sha = info && files.get(`${BLOG_DIR}/${info.folder}/${info.file}`);
  if (!info || !sha) throw new InvalidPost('임시글 정보를 읽을 수 없습니다. GitHub에서 브랜치를 확인해 주세요.');
  const text = await git.text(sha);
  return {
    ...newDoc(localId),
    ...parsePost(text),
    kind: info.kind,
    folder: info.kind === 'edit' ? info.folder : null,
    file: info.file,
    original: info.kind === 'edit' ? text : '',
    baseSha: info.baseSha,
    images: folderImages(files, info.folder),
    draft: { id, head },
  };
}

async function uploadImages(git: Git, images: DocImage[], persist: Persist): Promise<void> {
  await mapLimit(images, 3, async (image) => {
    if (image.sha) return;
    if (!image.blob) throw new Error(`${image.name} 이미지를 찾을 수 없습니다.`);
    image.sha = await git.upload(new Uint8Array(await image.blob.arrayBuffer()));
    await persist(); // 뒤에서 실패해도 다시 올리지 않는다.
  });
}

async function commitDoc(git: Git, doc: EditorDoc, ...args: Parameters<Git['commit']>): Promise<string> {
  try {
    return await git.commit(...args);
  } catch (error) {
    // 오래전에 올린 blob을 GitHub가 정리했을 수 있다. 다음 시도에서 다시 올린다.
    if ((error as { status?: number }).status === 422) for (const image of doc.images) if (image.blob) image.sha = undefined;
    throw error;
  }
}

/** 글의 지금 내용을 drafts/{id} 브랜치에 커밋한다. 넘겨받은 doc의 저장 정보만 고친다. */
export async function saveDraft(git: Git, doc: EditorDoc, now: Date, persist: Persist): Promise<void> {
  // 저장하는 동안 글을 더 쓸 수 있으므로 내용은 처음에 떠 둔다.
  const text = renderFile(doc);
  const title = doc.meta.title;
  const images = [...doc.images];
  await uploadImages(git, images, persist);

  let parent: string;
  if (doc.draft) {
    const head = await git.head(`drafts/${doc.draft.id}`);
    // 지난번에 응답만 못 받고 저장은 됐던 경우다.
    if (head && doc.pendingDraft?.id === doc.draft.id && doc.pendingDraft.head === head) doc.draft.head = head;
    if (head !== doc.draft.head) throw new DraftConflict(head);
    parent = head;
  } else {
    const pending = doc.pendingDraft;
    const head = pending ? await git.head(`drafts/${pending.id}`) : null;
    if (pending && head === pending.head) {
      doc.draft = { id: pending.id, head };
      parent = head;
    } else parent = await git.mainHead();
  }

  let id = doc.draft?.id ?? draftId(now);
  const folder = doc.folder ?? id;
  const info: DraftFile = {
    version: 1,
    title,
    kind: doc.kind,
    folder,
    file: doc.file,
    baseSha: doc.baseSha,
    savedAt: now.toISOString(),
  };
  const changes: Change[] = [
    { path: '.draft.json', content: `${JSON.stringify(info, null, 2)}\n` },
    { path: `${BLOG_DIR}/${folder}/${doc.file}`, content: text },
    ...images.map(({ name, sha }) => ({ path: `${BLOG_DIR}/${folder}/${name}`, sha })),
  ];
  const commit = await commitDoc(git, doc, parent, await git.treeOf(parent), changes, `임시저장: ${title || '제목 없음'}`);

  doc.pendingDraft = { id, head: commit };
  await persist();
  if (doc.draft) {
    if (!(await git.advance(`drafts/${id}`, commit))) throw new DraftConflict(await git.head(`drafts/${id}`));
  } else if (!(await git.create(`drafts/${id}`, commit))) {
    // 같은 초에 만든 임시글이 있으면 뒤에 네 글자를 붙인다.
    id = `${id}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
    doc.pendingDraft = { id, head: commit };
    await persist();
    if (!(await git.create(`drafts/${id}`, commit))) throw new Error('임시글 브랜치를 만들지 못했습니다. 다시 시도해 주세요.');
  }
  doc.draft = { id, head: commit };
  doc.pendingDraft = undefined;
  await persist();
}

export type DraftCleanup = 'none' | 'deleted' | 'failed' | 'changed';

export interface PublishResult {
  slug: string;
  /** main에 새 커밋을 만들었는지. 이미 같은 내용이면 false */
  changed: boolean;
  draft: DraftCleanup;
}

export interface PublishInput {
  meta: PostMeta;
  /** 본문이 실제로 쓰는 이미지 이름 */
  usedImages: string[];
  now: Date;
}

/** 이전 시도가 응답만 못 받고 반영됐다면, 이제 발행된 글을 고치는 상태로 바꾼다. */
function adoptLandedPublish(doc: EditorDoc, files: Files): boolean {
  const pending = doc.pendingPublish;
  if (!pending || files.get(pending.path) !== pending.sha) return false;
  const [folder] = pending.path.slice(BLOG_DIR.length + 1).split('/index.');
  doc.kind = 'edit';
  doc.folder = folder;
  doc.baseSha = pending.sha;
  doc.original = pending.text;
  doc.pendingPublish = undefined;
  return true;
}

export async function publish(
  git: Git,
  cache: Cache,
  doc: EditorDoc,
  input: PublishInput,
  persist: Persist,
): Promise<PublishResult> {
  const used = doc.images.filter((image) => input.usedImages.includes(image.name));
  await uploadImages(git, used, persist);

  let rejectedAt: string | null = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const main = await mainFiles(git);
    if (main.head === rejectedAt) throw new Error('GitHub가 main 반영을 거절했습니다. 저장소의 브랜치 보호 설정을 확인해 주세요.');
    const landed = adoptLandedPublish(doc, main.files);
    if (landed) await persist();

    const meta: PostMeta = { ...input.meta };
    if (meta.keywords.length === 0) meta.keywords = [...meta.tags];
    if (doc.kind === 'new') {
      // 날짜를 고르지 않았으면 발행하는 순간의 날짜를 쓴다.
      meta.date ||= kstDate(input.now);
      if (!isDate(meta.date)) throw new InvalidPost('올바른 날짜를 입력해 주세요.');
      const taken = (await listPosts(git, cache, main.files)).map((post) => post.meta.slug);
      const problem = slugError(meta.slug, taken);
      if (problem) throw new InvalidPost(problem);
    } else {
      // 발행한 글의 주소와 날짜는 바꾸지 않는다.
      const { slug, date } = parsePost(doc.original).meta;
      Object.assign(meta, { slug, date });
    }

    const folder = doc.folder ?? `${meta.date}-${meta.slug}`;
    const path = `${BLOG_DIR}/${folder}/${doc.file}`;
    const text = renderFile(doc, meta);
    const sha = await blobSha(text);
    const current = main.files.get(path) ?? null;
    if (doc.kind === 'edit' && current !== doc.baseSha) {
      throw new SourceConflict(current, current ? await git.text(current) : null);
    }
    if (doc.kind === 'new' && [...main.files.keys()].some((name) => name.startsWith(`${BLOG_DIR}/${folder}/`))) {
      throw new InvalidPost('같은 이름의 글 폴더가 이미 있습니다. 글 주소를 바꿔 주세요.');
    }

    const changes: Change[] = [];
    for (const image of used) {
      const imagePath = `${BLOG_DIR}/${folder}/${image.name}`;
      const existing = main.files.get(imagePath);
      if (existing === image.sha) continue;
      if (existing) throw new InvalidPost(`${image.name} 이미지가 그사이 다른 그림으로 바뀌었습니다. 이미지를 다시 넣어 주세요.`);
      changes.push({ path: imagePath, sha: image.sha });
    }
    if (current !== sha) changes.unshift({ path, content: text });
    if (changes.length === 0) return { slug: meta.slug, changed: landed, draft: await cleanUpDraft(git, doc) };

    const message = `${doc.kind === 'new' ? '글 발행' : '글 수정'}: ${meta.title}`;
    const commit = await commitDoc(git, doc, main.head, main.tree, changes, message);
    doc.pendingPublish = { path, sha, text };
    await persist();
    if (await git.advance('main', commit)) {
      return { slug: meta.slug, changed: true, draft: await cleanUpDraft(git, doc) };
    }
    // 그사이 main이 움직였다. 새 main에서 처음부터 다시 확인하고 만든다.
    rejectedAt = main.head;
  }
  throw new Error('main이 계속 바뀌어 발행하지 못했습니다. 잠시 뒤에 다시 시도해 주세요.');
}

/** 발행은 이미 끝났으므로 여기서 실패해도 오류로 던지지 않는다. */
export async function cleanUpDraft(git: Git, doc: Pick<EditorDoc, 'draft' | 'pendingDraft'>): Promise<DraftCleanup> {
  const draft = doc.draft ?? doc.pendingDraft;
  if (!draft) return 'none';
  try {
    const branch = `drafts/${draft.id}`;
    const head = await git.head(branch);
    if (head === null) return doc.draft ? 'deleted' : 'none';
    // 다른 기기에서 더 저장한 내용이 있으면 지우지 않는다.
    if (head !== draft.head && head !== doc.pendingDraft?.head) return 'changed';
    await git.remove(branch);
    return 'deleted';
  } catch {
    return 'failed';
  }
}
