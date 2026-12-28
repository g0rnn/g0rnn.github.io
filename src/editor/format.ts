// 도구 버튼이 글에 넣을 내용을 계산한다. 화면과 무관한 순수 함수다.

export interface Edit {
  /** 바꿀 범위 */
  start: number;
  end: number;
  insert: string;
  /** 바꾼 뒤의 선택 범위 */
  selectStart: number;
  selectEnd: number;
}

export type Format = 'bold' | 'link' | 'code';

function wrap(text: string, start: number, end: number, mark: string): Edit {
  const selected = text.slice(start, end);
  const size = mark.length;
  // 이미 감싼 부분이면 벗긴다.
  if (text.slice(start - size, start) === mark && text.slice(end, end + size) === mark) {
    return { start: start - size, end: end + size, insert: selected, selectStart: start - size, selectEnd: end - size };
  }
  return { start, end, insert: `${mark}${selected}${mark}`, selectStart: start + size, selectEnd: end + size };
}

export function applyFormat(format: Format, text: string, start: number, end: number): Edit {
  const selected = text.slice(start, end);

  if (format === 'bold') return wrap(text, start, end, '**');

  if (format === 'link') {
    if (/^https?:\/\/\S+$/.test(selected)) {
      return { start, end, insert: `[](${selected})`, selectStart: start + 1, selectEnd: start + 1 };
    }
    const url = 'https://';
    const urlStart = start + selected.length + 3;
    return {
      start,
      end,
      insert: `[${selected}](${url})`,
      selectStart: selected ? urlStart : start + 1,
      selectEnd: selected ? urlStart + url.length : start + 1,
    };
  }

  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const nextBreak = text.indexOf('\n', end);
  const lineEnd = nextBreak === -1 ? text.length : nextBreak;
  const isEmptyLine = start === end && text.slice(lineStart, lineEnd).trim() === '';
  if (!selected.includes('\n') && !isEmptyLine) return wrap(text, start, end, '`');

  // 여러 줄이나 빈 줄이면 코드 블록으로 넣는다. 본문에 ```가 있으면 더 긴 울타리를 쓴다.
  const longest = Math.max(2, ...(selected.match(/`{3,}/g) ?? []).map((ticks) => ticks.length));
  const fence = '`'.repeat(longest + 1);
  const before = start > lineStart ? '\n' : '';
  const after = end < lineEnd ? '\n' : '';
  const content = selected.replace(/\n$/, '');
  const insert = `${before}${fence}\n${content}\n${fence}${after || (selected.endsWith('\n') ? '\n' : '')}`;
  const language = start + before.length + fence.length;
  return { start, end, insert, selectStart: language, selectEnd: language };
}

/** 이미지 설명에 들어가면 문법이 깨지는 글자를 막는다. */
export function imageMarkdown(name: string, alt: string, isMdx: boolean): string {
  const oneLine = alt.replace(/\s+/g, ' ').trim();
  const escaped = oneLine.replace(isMdx ? /[\\[\]{}<`*_]/g : /[\\[\]<`*_]/g, '\\$&');
  return `![${escaped}](./${encodeURI(name).replace(/[()]/g, '\\$&')})`;
}
