import type { EditorDoc } from './repo.ts';

// 이 브라우저의 자동 저장(docs)과 다시 받지 않아도 되는 저장소 내용(cache).

export interface LocalDoc extends EditorDoc {
  savedAt: number;
}

let database: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  if (database) return database;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('gornn-editor', 2);
    request.onupgradeneeded = () => {
      const { objectStoreNames } = request.result;
      // 글 기록(docs)은 버전이 올라가도 건드리지 않는다. cache는 다시 받을 수 있어 새로 만든다.
      if (!objectStoreNames.contains('docs')) request.result.createObjectStore('docs', { keyPath: 'localId' });
      if (objectStoreNames.contains('cache')) request.result.deleteObjectStore('cache');
      request.result.createObjectStore('cache', { keyPath: 'key' }).createIndex('usedAt', 'usedAt');
    };
    request.onsuccess = () => {
      const db = request.result;
      const reset = () => (database = undefined);
      db.onversionchange = () => {
        db.close();
        reset();
      };
      db.onclose = reset;
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
  database = opening;
  opening.catch(() => (database = undefined));
  return opening;
}

async function run<T>(store: 'docs' | 'cache', mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const request = action(transaction.objectStore(store));
    // 요청 성공이 아니라 트랜잭션이 끝나야 디스크에 남는다.
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? request.error);
    transaction.onerror = () => reject(transaction.error ?? request.error);
  });
}

export const localDocs = {
  async list(): Promise<LocalDoc[]> {
    const docs = await run<LocalDoc[]>('docs', 'readonly', (store) => store.getAll());
    return docs.sort((a, b) => b.savedAt - a.savedAt);
  },
  get: (id: string) => run<LocalDoc | undefined>('docs', 'readonly', (store) => store.get(id)),
  async put(doc: LocalDoc): Promise<void> {
    const write = () => run('docs', 'readwrite', (store) => store.put(doc));
    try {
      await write();
    } catch (error) {
      if ((error as DOMException | null)?.name !== 'QuotaExceededError') throw error;
      // 자리가 모자라면 다시 받을 수 있는 것을 비우고 글을 저장한다.
      await run('cache', 'readwrite', (store) => store.clear());
      await write();
    }
  },
  delete: (id: string) => run('docs', 'readwrite', (store) => store.delete(id)),
};

interface CacheEntry {
  key: string;
  value: unknown;
  size: number;
  usedAt: number;
}

const CACHE_COUNT = 300;
const CACHE_BYTES = 100 * 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
let pruneTimer: ReturnType<typeof setTimeout> | undefined;

const putEntry = (key: string, value: unknown) =>
  run('cache', 'readwrite', (store) =>
    store.put({ key, value, size: value instanceof Blob ? value.size : 0, usedAt: Date.now() } satisfies CacheEntry),
  );

/** 최근에 쓴 것부터 세어 상한을 넘는 나머지를 지운다. */
async function pruneCache(): Promise<void> {
  const db = await open();
  const cursors = db.transaction('cache', 'readwrite').objectStore('cache').index('usedAt').openCursor(null, 'prev');
  let count = 0;
  let bytes = 0;
  cursors.onsuccess = () => {
    const cursor = cursors.result;
    if (!cursor) return;
    count += 1;
    bytes += (cursor.value as CacheEntry).size;
    if (count > CACHE_COUNT || bytes > CACHE_BYTES) cursor.delete();
    cursor.continue();
  };
}

export const repoCache = {
  async get(key: string): Promise<unknown> {
    const entry = await run<CacheEntry | undefined>('cache', 'readonly', (store) => store.get(key));
    // 쓴 때는 하루에 한 번만 고쳐 적는다.
    if (entry && Date.now() - entry.usedAt > DAY) void putEntry(key, entry.value).catch(() => undefined);
    return entry?.value;
  },
  async set(key: string, value: unknown): Promise<void> {
    await putEntry(key, value);
    clearTimeout(pruneTimer);
    pruneTimer = setTimeout(() => void pruneCache().catch(() => undefined), 1000);
  },
};
