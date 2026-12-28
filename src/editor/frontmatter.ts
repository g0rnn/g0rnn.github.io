import { load } from 'js-yaml';

// 글 파일을 "frontmatter 원문 + 본문"으로 나눠 들고 있다가 다시 합친다.
// 고치지 않은 줄은 원문을 그대로 쓰므로, 읽고 바로 쓰면 바이트가 같다.

export interface PostMeta {
  title: string;
  description: string;
  slug: string;
  /** YYYY-MM-DD */
  date: string;
  tags: string[];
  keywords: string[];
}


export interface ParsedPost {
  meta: PostMeta;
  body: string;
}

interface Split {
  /** 여는 `---`까지(BOM 포함) */
  open: string;
  yaml: string;
  /** 닫는 `---` 줄과 본문 앞의 빈 줄 */
  close: string;
  body: string;
}

const FRONTMATTER = /^(\uFEFF?---[ \t]*\n)([\s\S]*?\n)?(---[ \t]*(?:\n|$)\n*)/;
const EMPTY_META: PostMeta = { title: '', description: '', slug: '', date: '', tags: [], keywords: [] };
const META_KEYS = ['title', 'description', 'slug', 'date', 'tags', 'keywords'] as const;

const toLf = (text: string) => text.replace(/\r\n/g, '\n');

function split(text: string): Split {
  const match = FRONTMATTER.exec(text);
  if (!match) return { open: '', yaml: '', close: '', body: text };
  return { open: match[1], yaml: match[2] ?? '', close: match[3], body: text.slice(match[0].length) };
}

function toStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

function readMeta(yaml: string): PostMeta {
  const data = load(yaml);
  if (data === null || data === undefined) return { ...EMPTY_META };
  if (typeof data !== 'object' || Array.isArray(data)) throw new Error('글 정보(frontmatter)를 읽을 수 없습니다.');
  const record = data as Record<string, unknown>;
  const text = (key: string) => (record[key] === undefined || record[key] === null ? '' : String(record[key]));
  return {
    title: text('title'),
    description: text('description'),
    slug: text('slug'),
    date: record.date instanceof Date ? record.date.toISOString().slice(0, 10) : text('date'),
    tags: toStringList(record.tags),
    keywords: toStringList(record.keywords),
  };
}

export function parsePost(text: string): ParsedPost {
  const { yaml, body } = split(toLf(text));
  return { meta: readMeta(yaml), body };
}

/** 따옴표 없이 써도 같은 문자열로 읽히면 그대로, 아니면 큰따옴표로 감싼다. */
export function yamlString(value: string, inList = false): string {
  const plainLooksSafe =
    value !== '' && value === value.trim() && !/[\n\r\t\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/.test(value);
  if (plainLooksSafe && !(inList && /[,[\]{}]/.test(value))) {
    try {
      const parsed = load(inList ? `k: [${value}]\n` : `k: ${value}\n`) as { k: unknown };
      const read = inList ? (parsed.k as unknown[]) : parsed.k;
      if (inList ? Array.isArray(read) && read.length === 1 && read[0] === value : read === value) return value;
    } catch {
      // 따옴표가 필요한 값이다.
    }
  }
  // JSON 문자열은 YAML의 큰따옴표 문자열로도 올바르다. JSON이 그대로 두는 제어 문자만 더 바꾼다.
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029\ufeff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function serializeEntry(key: keyof PostMeta, meta: PostMeta): string {
  const value = meta[key];
  if (Array.isArray(value)) return `${key}: [${value.map((item) => yamlString(item, true)).join(', ')}]\n`;
  // 날짜는 따옴표 없이 적는다. 기존 글과 같은 표기다.
  if (key === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return `date: ${value}\n`;
  return `${key}: ${yamlString(value)}\n`;
}

const isSame = (a: PostMeta, b: PostMeta, key: keyof PostMeta) => JSON.stringify(a[key]) === JSON.stringify(b[key]);
const isEmpty = (meta: PostMeta, key: keyof PostMeta) => meta[key].length === 0;

/** 최상위 키마다 원문 줄을 묶는다. 들여쓴 줄, 목록, 주석은 바로 앞 키에 딸린다. */
function splitEntries(yaml: string): { key: string | null; lines: string[] }[] {
  const entries: { key: string | null; lines: string[] }[] = [];
  for (const line of yaml.match(/[^\n]*\n/g) ?? []) {
    const key = /^(?:"([^"]+)"|'([^']+)'|([^\s#\-[\]{},"'][^:]*?))\s*:(?:\s|$)/.exec(line);
    if (key) entries.push({ key: key[1] ?? key[2] ?? key[3], lines: [line] });
    else if (entries.length > 0) entries[entries.length - 1].lines.push(line);
    else entries.push({ key: null, lines: [line] });
  }
  return entries;
}

function updateYaml(yaml: string, before: PostMeta, after: PostMeta): string {
  const entries = splitEntries(yaml);
  for (const key of META_KEYS) {
    if (isSame(before, after, key)) continue;
    const entry = entries.find((item) => item.key === key);
    if (!entry) {
      if (!isEmpty(after, key)) entries.push({ key, lines: [serializeEntry(key, after)] });
      continue;
    }
    // 값 뒤에 붙은 빈 줄과 주석은 남긴다.
    let end = entry.lines.length;
    while (end > 1 && /^(#.*)?\n$/.test(entry.lines[end - 1])) end -= 1;
    entry.lines = [serializeEntry(key, after), ...entry.lines.slice(end)];
  }
  const updated = entries.flatMap((entry) => entry.lines).join('');
  const check = readMeta(updated);
  if (META_KEYS.some((key) => !isSame(check, after, key))) {
    throw new Error('글 정보(frontmatter)를 올바르게 고치지 못했습니다.');
  }
  return updated;
}

function newYaml(meta: PostMeta): string {
  // 임시글은 아직 비어 있는 항목이 있을 수 있다. 빈 항목은 적지 않는다.
  return META_KEYS.filter((key) => key === 'title' || !isEmpty(meta, key))
    .map((key) => serializeEntry(key, meta))
    .join('');
}

/** 원문에 고친 내용만 반영해 파일 전체를 만든다. */
export function serializePost(original: string, meta: PostMeta, body: string): string {
  if (original === '') {
    const text = body.replace(/^\n+/, '');
    return `---\n${newYaml(meta)}---\n\n${text}${text === '' || text.endsWith('\n') ? '' : '\n'}`;
  }
  const lf = toLf(original);
  const parts = split(lf);
  const before = readMeta(parts.yaml);
  const sameMeta = META_KEYS.every((key) => isSame(before, meta, key));
  if (sameMeta && parts.body === body) return original;

  const result = parts.open
    ? `${parts.open}${sameMeta ? parts.yaml : updateYaml(parts.yaml, before, meta)}${parts.close}${body}`
    : `---\n${newYaml(meta)}---\n\n${body}`;
  return original.includes('\r\n') ? result.replace(/\n/g, '\r\n') : result;
}
