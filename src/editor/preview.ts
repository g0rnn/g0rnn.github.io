import type { ElementContent, Root as HastRoot, RootContent } from 'hast';
import type { Image, ImageReference, Definition, Root as MdastRoot } from 'mdast';
import Slugger from 'github-slugger';
import { toHtml } from 'hast-util-to-html';
import rehypeAutolinkHeadings from 'rehype-autolink-headings';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema, type Options as Schema } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import remarkMdx from 'remark-mdx';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import remarkSmartypants from 'remark-smartypants';
import { unified } from 'unified';
import { SKIP, visit } from 'unist-util-visit';
import { headingLinkOptions } from '../lib/markdown-options.mjs';
import { highlightCode } from './highlight.ts';
import { isImageFile } from './image-files.ts';
import { checkMdx, folderFile, mdxHandlers, placeholder, readMdx, type Problem } from './mdx.ts';

export { folderFile, type Problem };

// 사이트 빌드와 같은 순서로 마크다운을 HTML로 바꾼다. 글에 든 코드는 해석만 하고 실행하지 않는다.

export interface Analysis {
  /** 본문이 쓰는 글 폴더의 이미지 이름 */
  images: string[];
  problems: Problem[];
}

export interface RenderResult {
  /** 최상위 블록마다 하나씩인 HTML */
  blocks: string[];
}

export class SyntaxProblem extends Error {
  readonly line: number;
  readonly reason: string;
  constructor(line: number, reason: string) {
    super(`MDX 문법 오류 (${line}번째 줄): ${reason}`);
    this.line = line;
    this.reason = reason;
  }
}

const local = (tagName: string, entries: Schema['attributes']) => entries?.[tagName] ?? [];
const withoutClassRules = Object.fromEntries(
  Object.entries(defaultSchema.attributes ?? {}).map(([tag, rules]) => [
    tag,
    rules.filter((rule) => !(Array.isArray(rule) && rule[0] === 'className')),
  ]),
);
const schema: Schema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), 'figure', 'figcaption', 'u', 'mark', 'small', 'abbr', 'time'],
  attributes: {
    ...withoutClassRules,
    code: ['dataMeta'],
    img: [...local('img', withoutClassRules), 'dataLocalSrc'],
    '*': [...local('*', withoutClassRules), 'className', 'style', 'ariaHidden', 'ariaLabel'],
  },
  // 미리보기 안에서만 쓰는 id라 접두어를 붙이지 않아야 각주와 제목 링크가 실제 글과 같다.
  clobber: [],
  strip: ['script', 'style'],
};

const STYLE_PROPERTIES =
  /^(?:(?:min-|max-)?(?:width|height)|margin(?:-\w+)?|padding(?:-\w+)?|text-align|text-decoration|vertical-align|float|clear|display|color|background-color|border(?:-[\w-]+)?|font-(?:size|weight|style)|line-height|gap|flex(?:-\w+)?|justify-content|align-items|object-fit|white-space|overflow(?:-[xy])?)$/;

function safeStyle(style: string): string {
  return style
    .split(';')
    .map((declaration) => {
      const colon = declaration.indexOf(':');
      return [declaration.slice(0, colon).trim().toLowerCase(), declaration.slice(colon + 1).trim()];
    })
    .filter(([name, value]) => STYLE_PROPERTIES.test(name) && value !== '' && !/[\\<>@{}]|url|image|expression/i.test(value))
    .map(([name, value]) => `${name}: ${value}`)
    .join('; ');
}

const EMBEDS = new Set(['iframe', 'video', 'audio', 'object', 'embed', 'canvas', 'form', 'svg', 'math']);

/** 정화하기 전에: 코드 메타를 속성으로 옮기고, 스타일을 거르고, 끼워 넣는 요소는 자리만 남긴다. */
function rehypePrepare() {
  return (tree: HastRoot) => {
    visit(tree, 'element', (node, index, parent) => {
      if (EMBEDS.has(node.tagName) && parent && index !== undefined) {
        parent.children[index] = placeholder(`<${node.tagName}>`, false);
        return SKIP;
      }
      if (typeof node.properties.style === 'string') node.properties.style = safeStyle(node.properties.style) || undefined;
    });
  };
}

/** raw HTML을 다시 해석하면 node.data가 사라지므로 그 전에 옮긴다. */
function rehypeKeepMeta() {
  return (tree: HastRoot) => {
    visit(tree, 'element', (node) => {
      const meta = (node.data as { meta?: string } | undefined)?.meta;
      if (node.tagName === 'code' && meta) node.properties.dataMeta = meta;
    });
  };
}

interface MarkdownImage {
  node: Image | ImageReference;
  line: number;
  /** 글 폴더의 이미지로 다룰 경로. 다른 사이트의 주소면 null */
  source: string | null;
  isBroken: boolean;
}

/** Astro(remark-collect-images)와 같은 기준으로 글 폴더의 이미지를 가려낸다. */
function markdownImages(tree: MdastRoot): MarkdownImage[] {
  const definitions = new Map<string, Definition>();
  visit(tree, 'definition', (node) => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
  });
  const images: MarkdownImage[] = [];
  visit(tree, (node) => {
    if (node.type !== 'image' && node.type !== 'imageReference') return;
    const raw = node.type === 'image' ? node.url : definitions.get(node.identifier)?.url;
    if (!raw) return;
    const line = node.position?.start.line ?? 1;
    try {
      const url = decodeURI(raw);
      images.push({ node, line, source: URL.canParse(url) || url.startsWith('/') ? null : url, isBroken: false });
    } catch {
      images.push({ node, line, source: raw, isBroken: true });
    }
  });
  return images;
}

function remarkLocalImages() {
  return (tree: MdastRoot) => {
    for (const { node, source } of markdownImages(tree)) {
      if (source === null) continue;
      node.data ??= {};
      node.data.hProperties = { ...node.data.hProperties, dataLocalSrc: source };
    }
  };
}

function textOf(node: ElementContent | RootContent): string {
  if (node.type === 'text') return node.value;
  return 'children' in node ? node.children.map(textOf).join('') : '';
}

function rehypeHeadingIds() {
  return (tree: HastRoot) => {
    const slugger = new Slugger();
    visit(tree, 'element', (node) => {
      if (!/^h[1-6]$/.test(node.tagName) || typeof node.properties.id === 'string') return;
      node.properties.id = slugger.slug(textOf(node));
    });
  };
}

function rehypeHighlight() {
  return async (tree: HastRoot) => {
    const jobs: Promise<void>[] = [];
    visit(tree, 'element', (node, index, parent) => {
      if (node.tagName !== 'pre' || !parent || index === undefined || node.children.length !== 1) return;
      const code = node.children[0];
      if (code.type !== 'element' || code.tagName !== 'code') return;
      const classes = ([] as unknown[]).concat(code.properties.className ?? []).join(' ');
      const lang = /\blanguage-(\S+)\b/.exec(classes)?.[1] ?? 'plaintext';
      if (lang === 'math') return;
      const meta = typeof code.properties.dataMeta === 'string' ? code.properties.dataMeta : undefined;
      delete code.properties.dataMeta;
      jobs.push(
        highlightCode(textOf(code), lang, meta)
          .then((block) => void (parent.children[index] = block))
          .catch(() => undefined), // 문법을 못 받아도 코드는 색 없이 보인다.
      );
      return SKIP;
    });
    await Promise.all(jobs);
  };
}

const markdown = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkSmartypants)
  .use(remarkLocalImages)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeKeepMeta)
  .use(rehypeRaw);

const mdxParser = unified().use(remarkParse).use(remarkMdx).use(remarkGfm).use(remarkSmartypants).use(remarkLocalImages);

const finish = unified()
  .use(rehypePrepare)
  .use(rehypeSanitize, schema)
  .use(rehypeHighlight)
  .use(rehypeHeadingIds)
  .use(rehypeAutolinkHeadings, headingLinkOptions);

function parseMdx(body: string): MdastRoot {
  try {
    return mdxParser.parse(body) as MdastRoot;
  } catch (error) {
    const { reason, line, place } = error as { reason?: string; line?: number; place?: { line?: number; start?: { line: number } } };
    throw new SyntaxProblem(line ?? place?.line ?? place?.start?.line ?? 1, reason ?? String(error));
  }
}

async function toTree(body: string, isMdx: boolean): Promise<HastRoot> {
  if (!isMdx) return (await markdown.run(markdown.parse(body))) as HastRoot;
  const mdast = parseMdx(body);
  await mdxParser.run(mdast);
  const toHast = unified()
    .use(remarkRehype, { handlers: mdxHandlers(readMdx(mdast)) })
    .use(rehypeKeepMeta);
  return (await toHast.run(mdast)) as HastRoot;
}

/** 이대로 발행하면 빌드가 실패할 곳을 찾는다. files는 글 폴더에 있는 파일 이름이다. */
export function analyze(body: string, isMdx: boolean, files: string[]): Analysis {
  let tree: MdastRoot;
  try {
    tree = isMdx ? parseMdx(body) : (markdown.parse(body) as MdastRoot);
  } catch (error) {
    if (!(error instanceof SyntaxProblem)) throw error;
    return { images: [], problems: [{ line: error.line, message: `MDX 문법 오류: ${error.reason}` }] };
  }
  const { images: imports, problems } = isMdx ? checkMdx(tree) : { images: [], problems: [] };
  const images = new Set<string>();
  const check = (source: string, line: number) => {
    const name = folderFile(source);
    if (!name) problems.push({ line, message: `${source}: 글 폴더 밖의 이미지는 쓸 수 없습니다. 이미지를 글에 직접 넣어 주세요.` });
    else if (!isImageFile(name)) problems.push({ line, message: `${source}: 이미지 파일이 아닙니다.` });
    else if (!files.includes(name)) problems.push({ line, message: `${source}: 글 폴더에 없는 이미지입니다.` });
    else images.add(name);
  };
  for (const { source, line } of imports) check(source, line);
  for (const { source, line, isBroken } of markdownImages(tree)) {
    if (isBroken) problems.push({ line, message: `${source}: 이미지 주소의 % 표기가 올바르지 않습니다.` });
    else if (source !== null) check(source, line);
  }
  return { images: [...images], problems: problems.sort((a, b) => a.line - b.line) };
}

/**
 * 이미지 주소는 정화한 뒤에 넣는다. resolveImage가 아직 불러오는 중이면 undefined, 없으면 null을 준다.
 */
export async function renderPreview(
  body: string,
  isMdx: boolean,
  resolveImage: (name: string) => string | null | undefined,
): Promise<RenderResult> {
  const tree = (await finish.run(await toTree(body, isMdx))) as HastRoot;
  visit(tree, 'element', (node, index, parent) => {
    if (node.tagName !== 'img' || !parent || index === undefined) return;
    const source = node.properties.dataLocalSrc;
    if (typeof source !== 'string') return;
    delete node.properties.dataLocalSrc;
    const name = folderFile(source);
    const url = name ? resolveImage(name) : null;
    if (url) node.properties.src = url;
    else {
      const label = url === undefined ? `이미지를 불러오는 중: ${source}` : `이미지를 찾을 수 없습니다: ${source}`;
      parent.children[index] = {
        type: 'element',
        tagName: 'span',
        properties: { className: ['editor-placeholder'] },
        children: [{ type: 'text', value: label }],
      };
    }
  });

  const blocks: string[] = [];
  for (const child of tree.children) {
    const html = toHtml(child);
    if (child.type === 'text' && html.trim() === '' && blocks.length > 0) blocks[blocks.length - 1] += html;
    else blocks.push(html);
  }
  return { blocks };
}
