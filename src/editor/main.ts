import { applyFormat, imageMarkdown, type Format } from './format.ts';
import { Git } from './git.ts';
import { mimeOf, nextImageName } from './image-files.ts';
import { ImageProblem, processImage, type ProcessedImage } from './image-process.ts';
import {
  cleanUpDraft,
  DraftConflict,
  InvalidPost,
  isMdx,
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
  type PostSummary,
  type PublishResult,
} from './repo.ts';
import { canonicalTag, isDate, kstDate, kstTime, slugError, suggestSlug, tagError } from './rules.ts';
import { EditorClient, LoginRequired, parseLoginHash, readSession, SESSION_KEY, type AuthErrorCode } from './session.ts';
import { localDocs, repoCache } from './store.ts';
import { button, choose, collectRefs, h, holdLock, insertText, patchBlocks, type Refs } from './ui.ts';

const RESUME_KEY = 'gornn.resume';
const LOGIN_ERRORS: Record<AuthErrorCode, string> = {
  forbidden: '글을 쓸 권한이 없습니다.',
  denied: 'GitHub 로그인을 취소했습니다.',
  state: '로그인 시간이 지났거나 요청이 올바르지 않습니다. 다시 로그인해 주세요.',
  exchange: 'GitHub 로그인을 마치지 못했습니다. 잠시 뒤에 다시 시도해 주세요.',
};

/** 지금 열어 둔 글 하나의 상태 */
interface Open {
  doc: EditorDoc;
  /** 고칠 때마다 오른다. */
  revision: number;
  /** 저장소(임시글)에 저장된 revision */
  savedRevision: number;
  /** 이 브라우저에 저장된 revision */
  localRevision: number;
  localFailed: boolean;
  savedAt: Date | null;
  busy: 'saving' | 'publishing' | null;
  /** 이미지 이름 → 미리보기 주소 */
  urls: Map<string, string>;
  loading: Set<string>;
  release: () => void;
}

export function startEditor(root: HTMLElement): void {
  const refs: Refs = collectRefs(root);
  const body = refs.body as HTMLTextAreaElement;
  const title = refs.title as HTMLInputElement;
  const slugInput = refs.slug as HTMLInputElement;
  const dateInput = refs.date as HTMLInputElement;
  const descriptionInput = refs.description as HTMLTextAreaElement;
  const tagInput = refs.tagInput as HTMLInputElement;
  const keywordsInput = refs.keywords as HTMLInputElement;
  const publishDialog = refs.publishDialog as HTMLDialogElement;
  const imageDialog = refs.imageDialog as HTMLDialogElement;

  const workerUrl = root.dataset.worker!.replace(/\/+$/, '');
  const client = new EditorClient({
    workerUrl,
    storage: localStorage,
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    lock: (name, run) => navigator.locks.request(name, run) as ReturnType<typeof run>,
  });
  const git = new Git((method, path, data) => client.github(method, path, data));

  let open: Open | null = null;
  /** 저장이나 발행이 끝나기 전에 화면을 떠난 글. 다시 열면 여기 있는 것을 이어서 쓴다. */
  const background = new Map<string, Open>();
  let posts: PostSummary[] = [];
  /** 화면을 옮길 때마다 오른다. 늦게 온 응답이 다른 화면을 덮지 않게 한다. */
  let visit = 0;

  // ---------- 알림과 화면 전환 ----------

  function notify(...content: (Node | string)[]): void {
    refs.notice.replaceChildren(...content);
    refs.notice.hidden = content.length === 0;
  }

  const results = new Map<string, HTMLElement>();

  /** 글을 떠난 뒤에 끝난 일을 알린다. 화면을 옮겨도 닫을 때까지 남는다. */
  function showResult({ doc }: Open, ...content: (Node | string)[]): void {
    hideResult(doc.localId);
    const row = h('div', { className: 'notice' }, `"${doc.meta.title || '제목 없음'}": `, ...content);
    row.append(button('닫기', () => hideResult(doc.localId)));
    results.set(doc.localId, row);
    refs.result.append(row);
    refs.result.hidden = false;
  }

  function hideResult(localId: string): void {
    results.get(localId)?.remove();
    results.delete(localId);
    refs.result.hidden = results.size === 0;
  }

  /** 떠난 글의 저장이나 발행이 실패했을 때 이유와 다시 여는 길을 보인다. */
  function showFailure(target: Open, message: string): void {
    const { localId } = target.doc;
    showResult(target, message, button('글 열기', () => {
      hideResult(localId);
      openLocal(localId);
    }));
  }

  /** 헤더의 write는 로그인한 브라우저에만 보인다. 처음 열 때는 Header.astro가 넣는다. */
  function syncHeader(): void {
    const script = document.querySelector('nav script');
    const link = script?.parentElement?.querySelector('a[href="/write/"]');
    if (!readSession(localStorage)) link?.remove();
    else if (!link) script?.before(h('a', { href: '/write/' }, 'write'));
  }

  function showView(view: 'login' | 'home' | 'edit'): void {
    syncHeader();
    document.body.dataset.view = view;
    refs.loginView.hidden = view !== 'login';
    refs.homeView.hidden = view !== 'home';
    refs.editView.hidden = view !== 'edit';
  }

  const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

  function report(error: unknown, prefix = ''): void {
    syncHeader();
    if (!(error instanceof LoginRequired)) {
      console.error(error);
      notify(`${prefix}${messageOf(error)}`);
      return;
    }
    if (!open) {
      showLogin(error.message);
      return;
    }
    const kept = open.localFailed
      ? ' 이 브라우저에 저장하지 못했으니 로그인하기 전에 글을 따로 복사해 주세요.'
      : ' 쓰던 글은 이 브라우저에 저장했습니다.';
    notify(`${prefix}${error.message}${kept}`, button('다시 로그인', () => void login()));
  }

  function showLogin(message = ''): void {
    showView('login');
    notify(...(message ? [message] : []));
  }

  async function login(): Promise<void> {
    if (open) {
      await saveLocal(open, true);
      if (open.localFailed) {
        report(new LoginRequired());
        return;
      }
    }
    sessionStorage.setItem(RESUME_KEY, JSON.stringify({ search: location.search, localId: open?.doc.localId ?? null }));
    // return_to에는 쿼리를 붙일 수 없다. 돌아올 화면은 위에서 따로 적어 둔다.
    location.href = `${workerUrl}/auth/login?return_to=${encodeURIComponent(`${location.origin}/write/`)}`;
  }

  function navigate(search: string, options: { fresh?: boolean } = {}): void {
    history.pushState(null, '', `/write/${search}`);
    void route(options);
  }

  /** 이 브라우저에 남은 글을 복구할지 묻지 않고 바로 연다. */
  function openLocal(localId: string): void {
    history.pushState(null, '', `/write/?local=${localId}`);
    void route({ localId });
  }

  // ---------- 주소에 맞는 화면 열기 ----------

  async function route(options: { fresh?: boolean; localId?: string | null } = {}): Promise<void> {
    const token = ++visit;
    const isCurrent = () => token === visit;
    const { search } = location;
    for (const dialog of [publishDialog, imageDialog, refs.chooseDialog as HTMLDialogElement]) if (dialog.open) dialog.close();
    try {
      await closeEditor();
    } catch (error) {
      if (open) syncAddress(open);
      report(error);
      return;
    }
    if (!isCurrent()) return;
    // 떠나는 글을 저장하면서 주소를 그 글로 맞췄을 수 있다. 가려던 주소로 되돌린다.
    if (location.search !== search) history.replaceState(null, '', `/write/${search}`);
    if (!readSession(localStorage)) {
      showLogin();
      return;
    }

    const params = new URLSearchParams(location.search);
    try {
      const running = options.fresh ? undefined : findRunning(params);
      if (running) {
        await show(running.doc, isCurrent);
        return;
      }
      if (options.localId && (await resumeLocal(options.localId, isCurrent))) return;
      if (params.has('new')) await show(newDoc(crypto.randomUUID()), isCurrent);
      else if (params.has('local')) await routeLocal(params.get('local')!, isCurrent);
      else if (params.has('draft')) await routeDraft(params.get('draft')!, Boolean(options.fresh), isCurrent);
      else if (params.has('edit')) await routeEdit(params.get('edit')!, Boolean(options.fresh), isCurrent);
      else await showHome(isCurrent);
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof LoginRequired) {
        showLogin(error.message);
        return;
      }
      goHome();
      report(error);
    }
  }

  /** 주소가 가리키는 글이 아직 저장되거나 발행되는 중이면 그 글을 준다. */
  function findRunning(params: URLSearchParams): Open | undefined {
    return [...background.values()].find(({ doc }) => {
      if (params.has('local')) return doc.localId === params.get('local');
      if (params.has('draft')) return [doc.draft?.id, doc.pendingDraft?.id].includes(params.get('draft')!);
      return params.has('edit') && doc.kind === 'edit' && doc.meta.slug === params.get('edit');
    });
  }

  function goHome(): void {
    history.replaceState(null, '', '/write/');
    const token = ++visit;
    void showHome(() => token === visit, true);
  }

  async function resumeLocal(localId: string, isCurrent: () => boolean): Promise<boolean> {
    const record = await localDocs.get(localId);
    if (!record || !isCurrent()) return false;
    const { savedAt, ...doc } = record;
    await show(doc, isCurrent, new Date(savedAt));
    return true;
  }

  async function routeLocal(localId: string, isCurrent: () => boolean): Promise<void> {
    const record = await localDocs.get(localId);
    if (!isCurrent()) return;
    if (!record) {
      goHome();
      return;
    }
    const answer = await askRecovery(record.savedAt, record.meta.title, '처음 화면으로');
    if (!isCurrent()) return;
    if (answer === 'recover') await resumeLocal(localId, isCurrent);
    else goHome();
  }

  function askRecovery(savedAt: number, name: string, other: string): Promise<'recover' | 'other' | null> {
    return choose(refs, {
      title: '이 브라우저에 남은 글이 있습니다',
      text: `"${name || '제목 없음'}"의 ${formatTime(new Date(savedAt))} 내용입니다. 복구해서 이어서 쓸까요?`,
      choices: [
        { id: 'other', label: other },
        { id: 'recover', label: '복구하기', primary: true },
      ],
    });
  }

  /** 이 브라우저에 더 쓴 내용이 있으면 묻고, 복구했거나 그만두었으면 true를 준다. */
  async function offerLocal(matches: (doc: EditorDoc) => boolean, other: string, isCurrent: () => boolean): Promise<boolean> {
    const record = (await localDocs.list().catch(() => [])).find(matches);
    if (!record || !isCurrent()) return !isCurrent();
    const answer = await askRecovery(record.savedAt, record.meta.title, other);
    if (!isCurrent()) return true;
    if (answer === 'recover') return resumeLocal(record.localId, isCurrent);
    if (answer === null) goHome();
    return answer === null;
  }

  async function routeDraft(id: string, fresh: boolean, isCurrent: () => boolean): Promise<void> {
    const isSame = (doc: EditorDoc) => doc.draft?.id === id || doc.pendingDraft?.id === id;
    if (!fresh && (await offerLocal(isSame, '저장한 임시글 열기', isCurrent))) return;
    showLoading();
    const doc = await openDraft(git, id, crypto.randomUUID());
    await show(doc, isCurrent);
  }

  async function routeEdit(slug: string, fresh: boolean, isCurrent: () => boolean): Promise<void> {
    showLoading();
    const { files } = await mainFiles(git);
    const list = await listPosts(git, repoCache, files);
    if (!isCurrent()) return;
    posts = list;
    const post = posts.find((item) => item.meta.slug === slug);
    if (!post) throw new InvalidPost(`"${slug}" 글을 찾을 수 없습니다.`);
    if (!fresh) {
      const isSame = (doc: EditorDoc) => doc.kind === 'edit' && doc.folder === post.folder;
      if (await offerLocal(isSame, '발행된 글 열기', isCurrent)) return;
      const draft = (await listDrafts(git, repoCache)).find(({ info }) => info?.kind === 'edit' && info.folder === post.folder);
      if (!isCurrent()) return;
      if (draft) {
        const answer = await choose(refs, {
          title: '이 글을 고치던 임시글이 있습니다',
          text: `${formatTime(new Date(draft.info!.savedAt))}에 저장했습니다. 어느 쪽을 열까요?`,
          choices: [
            { id: 'post', label: '발행된 글 열기' },
            { id: 'draft', label: '임시글 열기', primary: true },
          ],
        });
        if (!isCurrent()) return;
        if (answer === null) return goHome();
        if (answer === 'draft') {
          history.replaceState(null, '', `/write/?draft=${draft.id}`);
          return routeDraft(draft.id, false, isCurrent);
        }
      }
    }
    await show(await openPost(git, files, post, crypto.randomUUID()), isCurrent);
  }

  function showLoading(): void {
    notify('글을 불러오는 중입니다.');
  }

  // ---------- 첫 화면 ----------

  function formatTime(date: Date): string {
    return Number.isNaN(date.getTime()) ? '' : `${kstDate(date)} ${kstTime(date)}`;
  }

  function openLink(label: string, search: string): HTMLAnchorElement {
    const link = h('a', { href: `/write/${search}` }, label || '제목 없음');
    link.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      event.preventDefault();
      navigate(search);
    });
    return link;
  }

  /** 삭제 단추. 누르면 그 자리에서 한 번 더 묻는다. */
  function deleteControl(run: () => Promise<void>): HTMLElement {
    const box = h('span', { className: 'group' });
    const reset = () => {
      const start = button('삭제', ask, 'btn-plain');
      box.replaceChildren(start);
      return start;
    };
    const ask = () => {
      const cancel = button('취소', () => reset().focus(), 'btn-plain');
      const confirm = button('삭제', async () => {
        confirm.disabled = cancel.disabled = true;
        try {
          await run();
        } catch (error) {
          reset();
          report(error, '삭제하지 못했습니다. ');
        }
      }, 'btn');
      box.replaceChildren(h('span', { className: 'status' }, '정말 삭제할까요?'), confirm, cancel);
      cancel.focus();
    };
    reset();
    return box;
  }

  function fillList(list: HTMLElement, items: HTMLElement[], empty: string): void {
    list.setAttribute('aria-busy', 'false');
    list.replaceChildren(...(items.length > 0 ? items : [h('li', { className: 'text-muted' }, empty)]));
  }

  async function showLocalList(): Promise<void> {
    const docs = await localDocs.list().catch(() => []);
    refs.localSection.hidden = docs.length === 0;
    refs.localList.replaceChildren(
      ...docs.map((doc) => {
        const link = openLink(doc.meta.title, `?local=${doc.localId}`);
        // 목록에서 직접 고른 글은 복구할지 다시 묻지 않는다.
        link.addEventListener('click', (event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey) return;
          event.stopImmediatePropagation();
          event.preventDefault();
          openLocal(doc.localId);
        }, { capture: true });
        const time = h('time', {}, formatTime(new Date(doc.savedAt)));
        // 저장이나 발행이 끝나기 전에 지우면 끝난 결과를 적을 곳이 없다.
        const busy = background.get(doc.localId)?.busy;
        if (busy) return h('li', {}, link, time, h('span', { className: 'status' }, busy === 'saving' ? '임시저장 중…' : '발행 중…'));
        return h('li', {}, link, time, deleteControl(async () => {
          await localDocs.delete(doc.localId);
          await showLocalList();
        }));
      }),
    );
  }

  async function showDraftList(isCurrent: () => boolean): Promise<void> {
    const drafts = await listDrafts(git, repoCache);
    if (!isCurrent()) return;
    const items = drafts.map(({ id, info }) => {
      const name = info ? openLink(info.title, `?draft=${id}`) : h('span', {}, `drafts/${id} (임시글 정보를 읽을 수 없음)`);
      const label = info?.kind === 'edit' ? [h('span', { className: 'status' }, '발행한 글 수정')] : [];
      const row = h('li', {}, name, h('time', {}, info ? formatTime(new Date(info.savedAt)) : ''), ...label, deleteControl(async () => {
        await git.remove(`drafts/${id}`);
        row.remove();
        if (!refs.draftList.childElementCount) fillList(refs.draftList, [], '임시글이 없습니다.');
      }));
      return row;
    });
    fillList(refs.draftList, items, '임시글이 없습니다.');
  }

  async function showPostList(isCurrent: () => boolean): Promise<void> {
    const list = await listPosts(git, repoCache, (await mainFiles(git)).files);
    if (!isCurrent()) return;
    posts = list;
    const items = posts.map(({ meta }) => h('li', {}, openLink(meta.title, `?edit=${encodeURIComponent(meta.slug)}`), h('time', {}, meta.date)));
    fillList(refs.postList, items, '발행한 글이 없습니다.');
  }

  let homeRun = 0;

  /** 떠난 글의 일이 끝났을 때 보고 있던 목록을 맞춘다. */
  function refreshHome(): void {
    if (refs.homeView.hidden) return;
    const token = visit;
    void showHome(() => token === visit, true);
  }

  async function showHome(isVisit: () => boolean, keepNotice = false): Promise<void> {
    const run = ++homeRun;
    const isCurrent = () => isVisit() && run === homeRun;
    if (!keepNotice) notify();
    showView('home');
    for (const list of [refs.draftList, refs.postList]) {
      list.setAttribute('aria-busy', 'true');
      list.replaceChildren(h('li', { className: 'text-muted' }, '불러오는 중입니다.'));
    }
    const fail = (list: HTMLElement) => (error: unknown) => {
      if (!isCurrent()) return;
      fillList(list, [], '목록을 불러오지 못했습니다.');
      report(error);
    };
    await Promise.all([
      showLocalList(),
      showDraftList(isCurrent).catch(fail(refs.draftList)),
      showPostList(isCurrent).catch(fail(refs.postList)),
    ]);
  }

  // ---------- 편집 화면 ----------

  /** recoveredAt이 있으면 이 브라우저에 남은 글을 복구한 것이다. */
  async function show(doc: EditorDoc, isCurrent: () => boolean, recoveredAt: Date | null = null): Promise<void> {
    const running = background.get(doc.localId);
    const release = running?.release ?? (await holdLock(`gornn.doc.${doc.localId}`));
    if (!isCurrent()) {
      if (!running) release?.();
      return;
    }
    if (!release) {
      goHome();
      notify('다른 탭에서 같은 글을 쓰고 있습니다. 그 탭에서 이어서 써 주세요.');
      return;
    }
    const revision = recoveredAt ? 1 : 0;
    background.delete(doc.localId);
    hideResult(doc.localId);
    open = running ?? {
      doc,
      revision,
      savedRevision: 0,
      localRevision: revision,
      localFailed: false,
      savedAt: recoveredAt,
      busy: null,
      urls: new Map(),
      loading: new Set(),
      release,
    };
    title.value = doc.meta.title;
    body.value = doc.body;
    selectTab('write');
    notify();
    showView('edit');
    syncAddress(open);
    updateStatus();
    schedulePreview(0);
    if (doc.meta.title) {
      body.focus();
      body.setSelectionRange(0, 0);
      body.scrollTop = 0;
    } else title.focus();
  }

  async function closeEditor(): Promise<void> {
    const closing = open;
    if (!closing) return;
    await saveLocal(closing);
    if (closing.localFailed && closing.revision !== closing.savedRevision) {
      throw new Error('이 브라우저에 글을 저장하지 못해 화면을 옮기지 않았습니다. 임시저장을 먼저 해 주세요.');
    }
    if (open !== closing) return;
    open = null;
    clearTimeout(localTimer);
    clearTimeout(previewTimer);
    for (const url of closing.urls.values()) URL.revokeObjectURL(url);
    closing.urls.clear();
    if (closing.busy) {
      background.set(closing.doc.localId, closing);
      if (closing.busy === 'publishing') showResult(closing, '발행하는 중입니다. 끝나면 여기에 알립니다.');
    } else closing.release();
    patchBlocks(refs.preview, []);
  }

  /** 떠난 글의 일이 끝났으면 잠금을 풀고 목록을 맞춘다. */
  function settle(target: Open): void {
    if (target.busy || background.get(target.doc.localId) !== target) return;
    background.delete(target.doc.localId);
    target.release();
    refreshHome();
  }

  /** 새로고침해도 같은 글이 열리도록 주소를 맞춘다. */
  function syncAddress({ doc, localRevision }: Open): void {
    let search = localRevision > 0 ? `?local=${doc.localId}` : '?new';
    if (doc.draft) search = `?draft=${doc.draft.id}`;
    else if (doc.kind === 'edit') search = `?edit=${encodeURIComponent(doc.meta.slug)}`;
    if (location.search !== search) history.replaceState(null, '', `/write/${search}`);
  }

  function updateStatus(): void {
    if (!open) return;
    const { revision, savedRevision, localRevision, localFailed, savedAt, busy, doc } = open;
    const time = savedAt ? ` ${kstTime(savedAt)}` : '';
    let text = '';
    if (busy === 'saving') text = '임시저장 중…';
    else if (busy === 'publishing') text = '발행 중…';
    else if (revision === savedRevision) text = doc.draft ? `임시저장됨${time}` : '';
    else if (localFailed) text = '이 브라우저에 저장하지 못했습니다. 임시저장을 눌러 주세요.';
    else if (localRevision === revision) text = `이 브라우저에 저장됨${time} (임시저장 전)`;
    else text = '저장하지 않은 변경 있음';
    if (refs.status.textContent !== text) refs.status.textContent = text;
    (refs.saveDraft as HTMLButtonElement).disabled = busy !== null;
    (refs.openPublish as HTMLButtonElement).disabled = busy !== null;
    // 발행하는 동안에는 올린 내용과 달라지지 않게 고치지 못하게 한다.
    const isPublishing = busy === 'publishing';
    title.readOnly = body.readOnly = isPublishing;
    for (const node of root.querySelectorAll<HTMLButtonElement>('[data-format], [data-ref=pickImage]')) node.disabled = isPublishing;
    refs.publishStatus.textContent = isPublishing ? '발행 중…' : '';
    for (const node of publishDialog.querySelectorAll<HTMLInputElement>('input, textarea, button')) node.disabled = isPublishing;
  }

  // ---------- 자동 저장(IndexedDB) ----------

  let localTimer: ReturnType<typeof setTimeout> | undefined;
  let localQueue: Promise<void> = Promise.resolve();

  function saveLocal(target: Open, force = false): Promise<void> {
    localQueue = localQueue.then(async () => {
      const { revision, doc } = target;
      const isStored = target.localRevision === revision || target.savedRevision === revision;
      if (isStored && !force) return;
      const savedAt = new Date();
      try {
        await localDocs.put({ ...doc, savedAt: savedAt.getTime() });
        target.localRevision = revision;
        target.localFailed = false;
        target.savedAt = savedAt;
      } catch (error) {
        console.error(error);
        target.localFailed = true;
      }
      if (open === target) {
        syncAddress(target);
        updateStatus();
      }
    });
    return localQueue;
  }

  function changed(): void {
    if (!open) return;
    open.revision += 1;
    updateStatus();
    clearTimeout(localTimer);
    const target = open;
    localTimer = setTimeout(() => void saveLocal(target), 700);
  }

  /** 저장소에 올린 내용과 이 브라우저의 기록이 같을 때만 기록을 지운다. */
  function dropLocal(target: Open): Promise<void> {
    localQueue = localQueue.then(async () => {
      if (target.revision !== target.savedRevision) return;
      await localDocs.delete(target.doc.localId).catch(() => undefined);
      target.localRevision = 0;
    });
    return localQueue;
  }

  // ---------- 임시저장 ----------

  async function onSaveDraft(): Promise<void> {
    const target = open;
    if (!target || target.busy) return;
    if (target.revision === target.savedRevision && target.doc.draft) {
      updateStatus();
      return;
    }
    if (!target.doc.meta.title.trim() && !target.doc.body.trim()) {
      notify('저장할 내용이 없습니다.');
      return;
    }
    target.busy = 'saving';
    updateStatus();
    notify();
    const { revision } = target;
    await saveLocal(target);
    try {
      const now = new Date();
      await saveDraft(git, target.doc, now, () => saveLocal(target, true));
      target.savedRevision = revision;
      target.savedAt = now;
      await dropLocal(target);
    } catch (error) {
      await saveLocal(target, true);
      target.busy = null;
      if (open !== target) showFailure(target, `임시저장하지 못했습니다. ${messageOf(error)}`);
      else if (error instanceof DraftConflict) await resolveDraftConflict(target, error);
      else report(error, '임시저장하지 못했습니다. ');
    } finally {
      target.busy = null;
      settle(target);
      if (open === target) {
        syncAddress(target);
        updateStatus();
      }
    }
  }

  async function resolveDraftConflict(target: Open, conflict: DraftConflict): Promise<void> {
    const id = target.doc.draft?.id;
    updateStatus();
    const answer = conflict.head
      ? await choose(refs, {
          title: '다른 곳에서 이 임시글을 저장했습니다',
          text: '지금 화면의 글로 덮어쓸지, 다른 곳에서 저장한 글을 열지 골라 주세요. 다른 글을 열어도 지금 글은 이 브라우저에 남습니다.',
          choices: [
            { id: 'theirs', label: '다른 곳에서 저장한 글 열기' },
            { id: 'mine', label: '지금 글로 저장', primary: true },
          ],
        })
      : await choose(refs, {
          title: '임시글이 지워졌거나 이미 발행되었습니다',
          text: '다른 곳에서 이 임시글을 지웠거나 발행했습니다. 지금 화면의 글은 그대로 있습니다.',
          choices: [{ id: 'mine', label: '새 임시글로 저장', primary: true }],
        });
    if (open !== target || !answer) return;
    if (answer === 'theirs') {
      navigate(`?draft=${id}`, { fresh: true });
      return;
    }
    target.doc.draft = conflict.head && id ? { id, head: conflict.head } : null;
    target.doc.pendingDraft = undefined;
    target.busy = null;
    await onSaveDraft();
  }

  // ---------- 미리보기 ----------

  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let previewRun = 0;

  function schedulePreview(delay = 150): void {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => void updatePreview(), delay);
  }

  function imageUrl(target: Open, name: string): string | null | undefined {
    const image = target.doc.images.find((item) => item.name === name);
    if (!image) return null;
    const known = target.urls.get(name);
    if (known) return known;
    if (image.blob) {
      const url = URL.createObjectURL(image.blob);
      target.urls.set(name, url);
      return url;
    }
    if (image.sha && !target.loading.has(name)) {
      target.loading.add(name);
      void loadImage(target, name, image.sha);
    }
    return undefined;
  }

  async function loadImage(target: Open, name: string, sha: string): Promise<void> {
    try {
      let blob = (await repoCache.get(`blob:${sha}`).catch(() => undefined)) as Blob | undefined;
      if (!blob) {
        blob = new Blob([await git.bytes(sha)], { type: mimeOf(name) });
        await repoCache.set(`blob:${sha}`, blob).catch(() => undefined);
      }
      if (open !== target) return;
      target.urls.set(name, URL.createObjectURL(blob));
      schedulePreview(0);
    } catch (error) {
      console.error(error); // 다음 미리보기 때 다시 받는다.
    } finally {
      target.loading.delete(name);
    }
  }

  const loadPreview = () =>
    import('./preview.ts').catch(() => {
      throw new Error('미리보기 기능을 불러오지 못했습니다. 연결을 확인하고 새로고침해 주세요. 쓰던 글은 이 브라우저에 남아 있습니다.');
    });

  async function updatePreview(): Promise<void> {
    const target = open;
    if (!target) return;
    const run = ++previewRun;
    const { meta, body: text } = target.doc;
    refs.previewTitle.textContent = meta.title;
    refs.previewMeta.replaceChildren(
      h('time', {}, meta.date || kstDate(new Date())),
      ...meta.tags.map((tag) => h('span', {}, `#${tag}`)),
    );
    try {
      const { renderPreview } = await loadPreview();
      const { blocks } = await renderPreview(text, isMdx(target.doc), (name) => imageUrl(target, name));
      if (run !== previewRun || open !== target) return;
      patchBlocks(refs.preview, blocks);
      refs.previewError.hidden = true;
    } catch (error) {
      if (run !== previewRun || open !== target) return;
      // 쓰는 도중의 문법 오류는 흔하다. 마지막 미리보기는 그대로 둔다.
      refs.previewError.textContent = messageOf(error);
      refs.previewError.hidden = false;
    }
  }

  function followScroll(): void {
    const pane = refs.previewPane;
    const range = body.scrollHeight - body.clientHeight;
    if (range > 0) pane.scrollTop = (body.scrollTop / range) * (pane.scrollHeight - pane.clientHeight);
  }

  function onPreviewClick(event: MouseEvent): void {
    const link = (event.target as Element).closest('a');
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute('href') ?? '';
    if (href.startsWith('#')) {
      let id = href.slice(1);
      try {
        id = decodeURIComponent(id);
      } catch {
        // 그대로 찾는다.
      }
      refs.preview.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
    } else if (link.href) window.open(link.href, '_blank', 'noopener,noreferrer');
  }

  // ---------- 서식과 이미지 ----------

  function format(kind: Format): void {
    const edit = applyFormat(kind, body.value, body.selectionStart, body.selectionEnd);
    insertText(body, edit.start, edit.end, edit.insert);
    body.setSelectionRange(edit.selectStart, edit.selectEnd);
  }

  async function addImages(files: File[]): Promise<void> {
    const target = open;
    if (!target || target.busy === 'publishing' || files.length === 0 || imageDialog.open || publishDialog.open) return;
    const { selectionStart, selectionEnd } = body;
    const done: { image: ProcessedImage; url: string; alt: HTMLInputElement }[] = [];
    const problems: string[] = [];
    notify('이미지를 준비하는 중입니다.');
    for (const file of files) {
      try {
        const image = await processImage(file);
        done.push({ image, url: URL.createObjectURL(image.blob), alt: h('input', { type: 'text', placeholder: '이미지 설명', autocomplete: 'off' }) });
      } catch (error) {
        problems.push(`${file.name || '이미지'}: ${error instanceof ImageProblem ? error.message : '이미지를 처리하지 못했습니다.'}`);
      }
    }
    if (open !== target) return;
    notify(...(problems.length > 0 ? [problems.join(' ')] : []));
    if (done.length === 0) return;

    refs.imageRows.replaceChildren(
      ...done.map(({ url, alt, image }, index) => {
        alt.id = `image-alt-${index}`;
        const label = h('label', { htmlFor: alt.id, className: 'hint' }, `이미지 설명 (${image.extension.toUpperCase()}, ${Math.max(1, Math.round(image.blob.size / 1024))}KB)`);
        return h('div', { className: 'image-row' }, h('img', { src: url, alt: '' }), h('div', {}, label, alt));
      }),
    );
    imageDialog.returnValue = '';
    imageDialog.showModal();
    done[0].alt.focus();
    await new Promise((resolve) => imageDialog.addEventListener('close', resolve, { once: true }));
    for (const { url } of done) URL.revokeObjectURL(url);
    if (imageDialog.returnValue !== 'insert' || open !== target) return;

    const lines = done.map(({ image, alt }) => {
      const name = nextImageName(target.doc.images.map((item) => item.name), image.extension);
      target.doc.images.push({ name, blob: image.blob });
      return imageMarkdown(name, alt.value, isMdx(target.doc));
    });
    const before = body.value.slice(0, selectionStart);
    const after = body.value.slice(selectionEnd);
    const lead = before === '' || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
    const trail = after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n';
    insertText(body, selectionStart, selectionEnd, `${lead}${lines.join('\n\n')}${trail}`);
  }

  // ---------- 발행 창 ----------

  let tags: string[] = [];
  let keywordsText = '';

  const knownTags = () => [...new Set(posts.flatMap((post) => post.meta.tags))].sort((a, b) => a.localeCompare(b));

  function setFieldError(input: HTMLElement, box: HTMLElement, message: string | null): boolean {
    box.textContent = message ?? '';
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    return !message;
  }

  function renderTags(): void {
    refs.tags.replaceChildren(
      ...tags.map((tag) => {
        const chip = button(`#${tag} ×`, () => {
          tags = tags.filter((item) => item !== tag);
          updateMeta({ tags });
          renderTags();
          tagInput.focus();
        }, '');
        chip.setAttribute('aria-label', `${tag} 태그 빼기`);
        return chip;
      }),
    );
  }

  /** 입력 칸에 남은 글자를 태그로 넣는다. 넣을 수 없는 태그면 false */
  function commitTag(): boolean {
    for (const part of tagInput.value.split(',')) {
      const tag = canonicalTag(part, [...tags, ...knownTags()]);
      if (!tag || tags.includes(tag)) continue;
      if (!setFieldError(tagInput, refs.tagError, tagError(tag))) return false;
      tags = [...tags, tag];
    }
    setFieldError(tagInput, refs.tagError, null);
    tagInput.value = '';
    updateMeta({ tags });
    renderTags();
    return true;
  }

  function updateMeta(patch: Partial<EditorDoc['meta']>): void {
    if (!open) return;
    const next = { ...open.doc.meta, ...patch };
    if (JSON.stringify(next) === JSON.stringify(open.doc.meta)) return;
    open.doc.meta = next;
    changed();
    schedulePreview();
  }

  function setProblem(...lines: (Node | string)[]): void {
    refs.publishProblem.replaceChildren(...lines.map((line) => h('p', {}, line)));
    refs.publishProblem.hidden = lines.length === 0;
  }

  function showAddress(): void {
    refs.address.textContent = `g0rnn.github.io/${slugInput.value}${slugInput.value ? '/' : ''}`;
  }

  function checkDate(): boolean {
    return setFieldError(dateInput, refs.dateError, isDate(dateInput.value) ? null : '올바른 날짜를 입력해 주세요.');
  }

  /** 발행 창을 닫고 본문의 그 줄을 고른다. */
  function goToLine(line: number): void {
    publishDialog.close();
    selectTab('write');
    const lines = body.value.split('\n');
    const start = lines.slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0);
    // 커서만 둔 채 초점을 주면 브라우저가 그 줄까지 스크롤한다.
    body.setSelectionRange(start, start);
    body.blur();
    body.focus();
    body.setSelectionRange(start, start + (lines[line - 1] ?? '').length);
  }

  function checkSlug(): boolean {
    if (!open || open.doc.kind === 'edit') return setFieldError(slugInput, refs.slugError, null);
    return setFieldError(slugInput, refs.slugError, slugError(slugInput.value, posts.map((post) => post.meta.slug)));
  }

  function openPublishDialog(): void {
    if (!open || open.busy) return;
    const { meta, kind } = open.doc;
    if (!meta.title.trim()) {
      notify('제목을 입력해 주세요.');
      title.focus();
      return;
    }
    if (!open.doc.body.trim()) {
      notify('본문을 입력해 주세요.');
      body.focus();
      return;
    }
    notify();
    setProblem();
    tags = [...meta.tags];
    keywordsText = meta.keywords.join(', ');
    slugInput.value = meta.slug || suggestSlug(meta.title);
    slugInput.hidden = kind === 'edit';
    showAddress();
    descriptionInput.value = meta.description;
    keywordsInput.value = keywordsText;
    tagInput.value = '';
    dateInput.value = meta.date || kstDate(new Date());
    dateInput.readOnly = kind === 'edit';
    refs.dateHint.textContent = kind === 'edit' ? '처음 발행한 날짜를 유지합니다.' : '한국 시간 기준입니다. 고치지 않으면 발행하는 날의 날짜를 씁니다.';
    for (const [input, box] of [[slugInput, refs.slugError], [descriptionInput, refs.descriptionError], [tagInput, refs.tagError], [dateInput, refs.dateError]]) setFieldError(input, box, null);
    renderTags();
    fillKnownTags();
    publishDialog.showModal();
    (kind === 'edit' || slugInput.value ? descriptionInput : slugInput).focus();
    // 태그 제안과 주소 중복 검사에 쓸 최신 목록. 발행할 때 최신 main으로 한 번 더 검사한다.
    void mainFiles(git)
      .then(({ files }) => listPosts(git, repoCache, files))
      .then((list) => {
        posts = list;
        fillKnownTags();
        if (slugInput.value) checkSlug();
      })
      .catch((error) => {
        if (publishDialog.open) setProblem(messageOf(error));
      });
  }

  function fillKnownTags(): void {
    refs.knownTags.replaceChildren(...knownTags().map((tag) => h('option', { value: tag })));
  }

  async function onPublish(): Promise<void> {
    const target = open;
    if (!target || target.busy) return;
    const isTagOk = commitTag();
    const isSlugOk = checkSlug();
    const isDescriptionOk = setFieldError(descriptionInput, refs.descriptionError, descriptionInput.value.trim() ? null : '설명을 입력해 주세요.');
    const isDateOk = target.doc.kind === 'edit' || checkDate();
    if (!isTagOk || !isSlugOk || !isDescriptionOk || !isDateOk) {
      (!isSlugOk ? slugInput : !isDescriptionOk ? descriptionInput : !isTagOk ? tagInput : dateInput).focus();
      return;
    }

    if (target.doc.kind === 'new') updateMeta({ slug: slugInput.value });
    setBusy(target, 'publishing');
    setProblem();
    try {
      const { analyze } = await loadPreview();
      const { images, problems } = analyze(target.doc.body, isMdx(target.doc), target.doc.images.map(({ name }) => name));
      if (problems.length > 0) {
        if (open !== target) showFailure(target, '발행하지 못했습니다. 고쳐야 할 곳이 있으니 글을 열어 다시 발행해 주세요.');
        else {
          const lines = problems.map(({ line, message }) => button(`${line}번째 줄: ${message}`, () => goToLine(line), 'problem'));
          setProblem('이대로는 발행할 수 없습니다. 누르면 그 줄로 갑니다.', ...lines);
        }
        return;
      }
      const { revision } = target;
      await saveLocal(target);
      const input = { meta: { ...target.doc.meta }, usedImages: images, now: new Date() };
      const result = await publish(git, repoCache, target.doc, input, () => saveLocal(target, true));
      target.savedRevision = revision;
      await finishPublish(target, result);
    } catch (error) {
      await saveLocal(target, true);
      const message = `발행하지 못했습니다. ${messageOf(error)}`;
      if (open !== target) {
        console.error(error);
        showFailure(target, message);
      } else if (error instanceof SourceConflict) {
        setBusy(target, null);
        publishDialog.close();
        await resolveSourceConflict(target, error);
      } else if (error instanceof LoginRequired) {
        publishDialog.close();
        report(error, '발행하지 못했습니다. ');
      } else {
        console.error(error);
        // 발행 중에 다시 연 글이면 발행 창이 닫혀 있다.
        if (publishDialog.open) setProblem(message);
        else notify(message);
      }
    } finally {
      setBusy(target, null);
    }
  }

  function setBusy(target: Open, busy: Open['busy']): void {
    target.busy = busy;
    if (open === target) updateStatus();
    settle(target);
  }

  async function finishPublish(target: Open, result: PublishResult): Promise<void> {
    await dropLocal(target);
    const { draft } = target.doc;
    const isHere = open === target;
    setBusy(target, null);
    if (isHere) {
      publishDialog.close();
      await closeEditor();
      goHome();
    }
    const tell = (...content: (Node | string)[]) => (isHere ? notify(...content) : showResult(target, ...content));

    const url = `https://g0rnn.github.io/${result.slug}/`;
    const link = h('a', { href: url, target: '_blank', rel: 'noopener' }, url);
    const message: (Node | string)[] = result.changed
      ? ['발행했습니다. 사이트에 반영되기까지 1분 안팎 걸립니다. ', link]
      : ['발행된 글과 내용이 같아 새로 반영한 것은 없습니다. ', link];
    if (result.draft === 'changed') {
      message.push(' 다른 곳에서 임시글을 더 저장해서 임시글은 지우지 않았습니다.');
    }
    if (result.draft === 'failed') {
      const retry = button('임시글 지우기', async () => {
        retry.disabled = true;
        const outcome = await cleanUpDraft(git, { draft });
        if (outcome === 'failed') {
          retry.disabled = false;
          return;
        }
        tell(...message.slice(0, 2), outcome === 'changed' ? ' 다른 곳에서 임시글을 더 저장해서 지우지 않았습니다.' : ' 임시글도 지웠습니다.');
        refreshHome();
      });
      message.push(' 발행은 됐지만 임시글을 지우지 못했습니다.', retry);
    }
    tell(...message);
  }

  async function resolveSourceConflict(target: Open, conflict: SourceConflict): Promise<void> {
    const { slug } = target.doc.meta;
    const answer = conflict.sha
      ? await choose(refs, {
          title: '수정하는 동안 원본 글이 바뀌었습니다',
          text: '아직 발행하지 않았습니다. 지금 글로 덮어쓰면 그사이 바뀐 내용이 사라집니다. 최신 글을 열어도 지금 글은 이 브라우저에 남습니다.',
          source: conflict.text,
          choices: [
            { id: 'theirs', label: '최신 글 열기' },
            { id: 'mine', label: '지금 글로 덮어쓰기' },
          ],
        })
      : await choose(refs, {
          title: '수정하는 동안 원본 글이 지워졌습니다',
          text: '아직 발행하지 않았습니다. 지금 글로 다시 만들 수 있습니다.',
          choices: [{ id: 'mine', label: '지금 글로 다시 만들기' }],
        });
    if (open !== target || !answer) return;
    if (answer === 'theirs') {
      navigate(`?edit=${encodeURIComponent(slug)}`, { fresh: true });
      return;
    }
    // 방금 본 내용까지만 덮어쓴다. 그 뒤에 또 바뀌면 다시 묻는다.
    target.doc.baseSha = conflict.sha;
    openPublishDialog();
    await onPublish();
  }

  // ---------- 탭과 이벤트 ----------

  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[role=tab]')];

  function selectTab(name: 'write' | 'preview', focus = false): void {
    refs.split.dataset.tab = name;
    for (const tab of tabs) {
      const isSelected = tab.id === `tab-${name}`;
      tab.setAttribute('aria-selected', String(isSelected));
      tab.tabIndex = isSelected ? 0 : -1;
      if (isSelected && focus) tab.focus();
    }
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => selectTab(tab.id === 'tab-write' ? 'write' : 'preview'));
    tab.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') selectTab(tab.id === 'tab-write' ? 'preview' : 'write', true);
    });
  }

  refs.login.addEventListener('click', () => void login());
  refs.newPost.addEventListener('click', () => navigate('?new'));
  refs.logout.addEventListener('click', () => {
    localStorage.removeItem(SESSION_KEY);
    history.replaceState(null, '', '/write/');
    void route();
  });
  refs.back.addEventListener('click', () => navigate(''));
  refs.saveDraft.addEventListener('click', () => void onSaveDraft());
  refs.openPublish.addEventListener('click', openPublishDialog);

  // 입력 칸의 값은 읽기만 한다. 다시 써넣으면 조합 중인 한글이 깨진다.
  title.addEventListener('input', () => updateMeta({ title: title.value }));
  title.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    body.focus();
  });
  body.addEventListener('input', () => {
    if (!open) return;
    open.doc.body = body.value;
    changed();
    schedulePreview();
  });
  body.addEventListener('scroll', followScroll, { passive: true });
  refs.preview.addEventListener('click', onPreviewClick);

  for (const node of root.querySelectorAll<HTMLButtonElement>('[data-format]')) {
    node.addEventListener('click', () => format(node.dataset.format as Format));
  }
  refs.editView.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
    // 한글 자판에서는 key가 한글로 올 수 있어 자판 위치도 본다.
    const key = /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() : event.code.replace('Key', '').toLowerCase();
    if (key === 's') {
      event.preventDefault();
      void onSaveDraft();
      return;
    }
    const kind = ({ b: 'bold', k: 'link', e: 'code' } as Record<string, Format>)[key];
    if (!kind || event.target !== body) return;
    event.preventDefault();
    if (!event.isComposing) format(kind);
  });

  const imageInput = refs.imageInput as HTMLInputElement;
  refs.pickImage.addEventListener('click', () => imageInput.click());
  imageInput.addEventListener('change', () => {
    const files = [...(imageInput.files ?? [])];
    imageInput.value = '';
    void addImages(files);
  });
  body.addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files ?? [])];
    // 문서 프로그램은 글자를 복사해도 그림을 함께 넣는다. 글자가 있으면 글자를 붙인다.
    if (files.length === 0 || event.clipboardData?.getData('text/plain')) return;
    event.preventDefault();
    void addImages(files);
  });
  const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
  refs.editView.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    refs.split.classList.add('dropping');
  });
  refs.editView.addEventListener('dragleave', (event) => {
    if (!refs.editView.contains(event.relatedTarget as Node | null)) refs.split.classList.remove('dropping');
  });
  refs.editView.addEventListener('drop', (event) => {
    refs.split.classList.remove('dropping');
    if (!hasFiles(event)) return;
    event.preventDefault();
    void addImages([...(event.dataTransfer?.files ?? [])]);
  });
  refs.imageForm.addEventListener('submit', (event) => {
    event.preventDefault();
    imageDialog.close('insert');
  });
  refs.imageCancel.addEventListener('click', () => imageDialog.close(''));

  refs.publishForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void onPublish();
  });
  refs.publishCancel.addEventListener('click', () => publishDialog.close());
  publishDialog.addEventListener('cancel', (event) => {
    if (open?.busy === 'publishing') event.preventDefault();
  });
  dateInput.addEventListener('input', () => {
    if (checkDate()) updateMeta({ date: dateInput.value });
  });
  slugInput.addEventListener('input', () => {
    updateMeta({ slug: slugInput.value });
    showAddress();
    checkSlug();
  });
  descriptionInput.addEventListener('input', () => {
    updateMeta({ description: descriptionInput.value });
    if (descriptionInput.value.trim()) setFieldError(descriptionInput, refs.descriptionError, null);
  });
  tagInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter' || event.key === ',') {
      if (event.key === 'Enter' && !tagInput.value.trim()) return;
      event.preventDefault();
      commitTag();
    } else if (event.key === 'Backspace' && tagInput.value === '' && tags.length > 0) {
      tags = tags.slice(0, -1);
      updateMeta({ tags });
      renderTags();
    }
  });
  tagInput.addEventListener('change', () => void commitTag());
  keywordsInput.addEventListener('input', () => {
    if (keywordsInput.value === keywordsText) return;
    keywordsText = keywordsInput.value;
    updateMeta({ keywords: keywordsText.split(',').map((item) => item.trim()).filter(Boolean) });
  });

  // ---------- 떠날 때와 돌아올 때 ----------

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && open) void saveLocal(open);
  });
  window.addEventListener('beforeunload', (event) => {
    if ([...background.values()].some(({ busy }) => busy === 'publishing')) event.preventDefault();
    if (!open) return;
    const isStored = open.revision === open.savedRevision || open.revision === open.localRevision;
    if (isStored && open.busy !== 'publishing') return;
    void saveLocal(open);
    event.preventDefault();
  });
  window.addEventListener('popstate', () => void route());
  window.addEventListener('storage', (event) => {
    // 다른 탭에서 로그인하면 이 탭도 이어서 쓴다.
    if (event.key !== SESSION_KEY) return;
    syncHeader();
    if (!event.newValue) return;
    if (!refs.loginView.hidden) void route();
    else if (open) notify();
  });

  // ---------- 시작 ----------

  const result = parseLoginHash(location.hash);
  if (result) history.replaceState(null, '', location.pathname + location.search);
  if (result && 'error' in result) {
    showLogin(LOGIN_ERRORS[result.error]);
    return;
  }
  let resume: { search?: string; localId?: string | null } = {};
  if (result) {
    localStorage.setItem(SESSION_KEY, JSON.stringify(result.session));
    try {
      resume = JSON.parse(sessionStorage.getItem(RESUME_KEY) ?? '{}') ?? {};
    } catch {
      // 돌아올 화면을 모르면 첫 화면을 연다.
    }
    sessionStorage.removeItem(RESUME_KEY);
    if (resume.search) history.replaceState(null, '', `/write/${resume.search}`);
  }
  void route({ localId: resume.localId });
}
