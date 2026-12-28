import { tagSlug } from '../lib/tag-slug.ts';

export const BLOG_DIR = 'src/content/blog';

/** 글 주소로 쓰면 기존 페이지와 겹치는 이름. src/pages에 페이지를 더하면 여기도 더한다(테스트가 확인한다). */
export const RESERVED_SLUGS = ['about', 'tags', 'write', 'portfolio', '404', 'index', 'rss', 'blog'];

export function slugError(slug: string, taken: Iterable<string>): string | null {
  if (!slug) return '글 주소를 입력해 주세요.';
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return '영어 소문자, 숫자, 하이픈(-)만 쓸 수 있습니다. 하이픈은 글자 사이에만 넣습니다.';
  if (slug.length > 80) return '80자 이하로 줄여 주세요.';
  if (RESERVED_SLUGS.includes(slug)) return `"${slug}"는 블로그의 다른 페이지가 쓰는 주소입니다.`;
  for (const other of taken) if (other.toLowerCase() === slug) return '이미 다른 글이 쓰는 주소입니다.';
  return null;
}

/** 제목에 영어가 있을 때만 주소를 제안한다. */
export function suggestSlug(title: string): string {
  if (/[^\u0000-\u007f]/.test(title)) return '';
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '');
}

/** 대소문자나 띄어쓰기만 다른 태그는 이미 쓰던 표기로 바꾼다. */
export function canonicalTag(input: string, known: Iterable<string>): string {
  const tag = input.trim().replace(/^#+/, '').replace(/\s+/g, ' ').trim();
  for (const other of known) if (tagSlug(other) === tagSlug(tag)) return other;
  return tag;
}

export function tagError(tag: string): string | null {
  return /[/\\?#%]/.test(tag) ? '태그에는 / \\ ? # % 를 쓸 수 없습니다.' : null;
}

function kstParts(now: Date): string {
  // 한국은 일광 절약 시간이 없어 항상 UTC+9다.
  return new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString();
}

export const kstDate = (now: Date): string => kstParts(now).slice(0, 10);
export const kstTime = (now: Date): string => kstParts(now).slice(11, 16);

/** 달력에 실제로 있는 날짜(YYYY-MM-DD)인지 본다. 연도를 덜 입력한 값도 거른다. */
export function isDate(text: string): boolean {
  if (!/^2\d{3}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

/** 임시글 브랜치 이름에 쓰는 만든 시각. 예: 20261228-153310 */
export const draftId = (now: Date): string => kstParts(now).slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
