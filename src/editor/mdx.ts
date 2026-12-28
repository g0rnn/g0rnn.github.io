import type { ElementContent, Properties, Element } from 'hast';
import type { Root as MdastRoot } from 'mdast';
import type { Handlers, State } from 'mdast-util-to-hast';
import { find, html } from 'property-information';
import { visit } from 'unist-util-visit';
import { isImageFile } from './image-files.ts';

// 기존 .mdx 글의 이미지 import, <Image>, <Quote>를 해석한다. 문법 나무만 읽고 코드는 실행하지 않는다.

// estree에서 쓰는 만큼만 적은 형태
interface Expr {
  type: string;
  [key: string]: any;
}
/** 이대로 발행하면 사이트 빌드가 실패하는 곳 */
export interface Problem {
  /** 본문에서 몇 번째 줄인지 */
  line: number;
  message: string;
}
interface JsxAttribute {
  type: 'mdxJsxAttribute' | 'mdxJsxExpressionAttribute';
  name?: string;
  position?: Position;
  value?: string | null | { type: string; value: string; data?: { estree?: { body: Expr[] } | null } };
}
interface Position {
  start: { line: number };
}
interface JsxNode {
  position?: Position;
  type: 'mdxJsxFlowElement' | 'mdxJsxTextElement';
  name: string | null;
  attributes: JsxAttribute[];
  children: any[];
}
interface CodeNode {
  type: 'mdxjsEsm' | 'mdxFlowExpression' | 'mdxTextExpression';
  position?: Position;
  value: string;
  data?: { estree?: { body: Expr[] } | null };
}

/** 글 페이지([slug].astro)가 import 없이 쓰게 해 주는 컴포넌트 */
const PROVIDED = 'Quote';
const IMAGE = 'Image';
/** 이미지를 이 이름으로 import하면 컴포넌트나 Astro가 글마다 만드는 이름과 겹친다. */
const TAKEN = new Set([PROVIDED, IMAGE, 'Fragment', 'Content', 'MDXContent', 'frontmatter', 'getHeadings', 'url', 'file', 'arguments', 'eval']);
const IMAGE_FIELDS = new Set(['src', 'width', 'height']);
const IMAGE_ATTRIBUTES = /^(?:src|alt|width|height|class|className|style|id|title|loading|decoding|(?:aria|data)-[\w-]+)$/;
const isComponent = (name: string) => /^[A-Z]|\./.test(name);

/** 글 폴더 안의 경로면 폴더 기준 이름을, 밖이면 null을 준다. */
export function folderFile(path: string): string | null {
  const name = path.replace(/^(?:\.\/)+/, '');
  return name === '' || name.startsWith('/') || name.split('/').includes('..') || /^[@~#]/.test(name) ? null : name;
}

/** 이미지 import에서 이름과 파일을 읽는다. 다른 import면 null */
function imageImport(statement: Expr): { name: string; source: string } | null {
  if (statement.type !== 'ImportDeclaration' || statement.specifiers.length !== 1 || statement.attributes?.length) return null;
  const [specifier] = statement.specifiers;
  const source = statement.source.value;
  if (specifier.type !== 'ImportDefaultSpecifier' || !source.startsWith('./') || !isImageFile(source) || !folderFile(source)) return null;
  return { name: specifier.local.name, source };
}

function isImageComponentImport(statement: Expr): boolean {
  if (statement.type !== 'ImportDeclaration' || statement.source.value !== 'astro:assets' || statement.attributes?.length) return false;
  const [specifier] = statement.specifiers;
  return statement.specifiers.length === 1 && specifier.type === 'ImportSpecifier' && specifier.imported.name === IMAGE && specifier.local.name === IMAGE;
}

function statements(tree: MdastRoot): { statement: Expr; line: number }[] {
  const found: { statement: Expr; line: number }[] = [];
  visit(tree, 'mdxjsEsm' as never, (node: CodeNode) => {
    for (const statement of node.data?.estree?.body ?? []) {
      found.push({ statement, line: statement.loc?.start.line ?? node.position?.start.line ?? 1 });
    }
  });
  return found;
}

/** 미리보기에 쓸 이미지 import. 이름 → 파일 */
export function readMdx(tree: MdastRoot): Map<string, string> {
  unravel(tree);
  const images = statements(tree).flatMap(({ statement }) => imageImport(statement) ?? []);
  return new Map(images.map(({ name, source }) => [name, source]));
}

/**
 * 빌드가 되는 것이 확실한 문법만 통과시킨다: 글 폴더의 이미지 import, Image, Quote, HTML 태그, 글자와 숫자.
 * images에는 import한 이미지를 줄 번호와 함께 준다. 쓰지 않아도 파일이 없으면 빌드가 실패한다.
 */
export function checkMdx(tree: MdastRoot): { images: { source: string; line: number }[]; problems: Problem[] } {
  const problems: Problem[] = [];
  const images: { source: string; line: number }[] = [];
  const imported = new Set<string>();
  const names = new Set<string>();

  for (const { statement, line } of statements(tree)) {
    const image = imageImport(statement);
    if (!image && !isImageComponentImport(statement)) {
      problems.push({
        line,
        message:
          statement.type === 'ImportDeclaration'
            ? `"${statement.source.value}"을(를) import할 수 없습니다. import a from './그림.png'처럼 글 폴더의 이미지나 import { Image } from 'astro:assets'만 쓸 수 있습니다.`
            : 'export는 쓸 수 없습니다.',
      });
      continue;
    }
    const name = image?.name ?? IMAGE;
    if (names.has(name)) problems.push({ line, message: `${name}을(를) 두 번 import했습니다.` });
    else if (image && (TAKEN.has(name) || name.startsWith('_'))) problems.push({ line, message: `${name}은(는) 이미 쓰이는 이름입니다. 다른 이름으로 import해 주세요.` });
    names.add(name);
    if (image) {
      imported.add(name);
      images.push({ source: image.source, line });
    }
  }

  visit(tree, (node: any) => {
    if (node.type === 'mdxFlowExpression' || node.type === 'mdxTextExpression') {
      const code = node as CodeNode;
      const [statement] = code.data?.estree?.body ?? [];
      if (!statement || (statement.expression?.type !== 'ObjectExpression' && isPlain(statement.expression))) return;
      problems.push({
        line: code.position?.start.line ?? 1,
        message: `{${shorten(code.value)}}는 쓸 수 없습니다. 중괄호 글자를 그대로 보이려면 \\{ 처럼 앞에 \\를 붙여 주세요.`,
      });
    } else if (node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement') {
      problems.push(...checkElement(node as JsxNode, imported, names.has(IMAGE)));
    }
  });
  return { images, problems };
}

const shorten = (code: string) => (code.length > 40 ? `${code.slice(0, 40)}…` : code);

function checkElement(node: JsxNode, imported: Set<string>, hasImage: boolean): Problem[] {
  const line = node.position?.start.line ?? 1;
  const { name } = node;
  if (name === null) return [];
  const isImage = name === IMAGE;
  if (isImage && !hasImage) return [{ line, message: "<Image>를 쓰려면 import { Image } from 'astro:assets' 줄이 필요합니다." }];
  if (!isImage && name !== PROVIDED && !/^[a-z][a-z0-9]*$/.test(name)) {
    return [{ line, message: `<${name}>는 쓸 수 없습니다. <Image>, <Quote>와 HTML 태그만 쓸 수 있습니다.` }];
  }

  const problems: Problem[] = [];
  const given = new Set<string>();
  for (const attribute of node.attributes) {
    const at = attribute.position?.start.line ?? line;
    const refuse = (message: string) => problems.push({ line: at, message: `<${name}>의 ${message}` });
    if (attribute.type !== 'mdxJsxAttribute' || !attribute.name) {
      refuse('{...} 속성은 쓸 수 없습니다.');
      continue;
    }
    given.add(attribute.name);
    if (isImage ? !IMAGE_ATTRIBUTES.test(attribute.name) : attribute.name.includes(':')) {
      refuse(`${attribute.name} 속성은 쓸 수 없습니다.`);
      continue;
    }
    const expression = expressionOf(attribute);
    if (isImage && attribute.name === 'src') {
      if (expression?.type !== 'Identifier') refuse('src에는 src={a}처럼 import한 이미지를 넣어야 합니다.');
      else if (!imported.has(expression.name)) refuse(`src에 쓴 ${expression.name} 이미지를 import하는 줄이 없습니다.`);
      continue;
    }
    if (attribute.value && typeof attribute.value !== 'string') {
      const isField =
        expression?.type === 'MemberExpression' &&
        !expression.computed &&
        !expression.optional &&
        expression.object.type === 'Identifier' &&
        imported.has(expression.object.name) &&
        IMAGE_FIELDS.has(expression.property.name);
      const isAllowed = isField || (isPlain(expression) && (expression?.type !== 'ObjectExpression' || attribute.name === 'style'));
      if (!isAllowed) {
        refuse(`${attribute.name}={${shorten(attribute.value.value)}}는 쓸 수 없습니다. 글자나 숫자를 넣거나, 이미지 주소라면 import한 이름에 .src를 붙여 주세요.`);
        continue;
      }
      if (isField) continue;
    }
    if (!isImage) continue;
    const value = typeof attribute.value === 'string' ? attribute.value : literal(expression);
    if (attribute.name === 'alt' && typeof value !== 'string') refuse('alt에는 이미지 설명 글자를 넣어야 합니다.');
    if ((attribute.name === 'width' || attribute.name === 'height') && !/^[1-9]\d*$/.test(String(value))) {
      refuse(`${attribute.name}에는 단위 없이 숫자만 넣어야 합니다.`);
    }
  }
  if (isImage && !given.has('src')) problems.push({ line, message: '<Image>에 src={a}처럼 import한 이미지를 넣어야 합니다.' });
  if (isImage && !given.has('alt')) problems.push({ line, message: '<Image>에 alt="이미지 설명"이 필요합니다. 설명이 없으면 alt=""로 적습니다.' });
  return problems;
}

/** 값이 그대로 적힌 식인지. 이름을 찾거나 계산해야 하면 false */
function isPlain(node: Expr | undefined): boolean {
  if (node?.type === 'ObjectExpression') {
    return node.properties.every(
      (property: Expr) =>
        property.type === 'Property' &&
        property.kind === 'init' &&
        !property.computed &&
        property.value.type !== 'ObjectExpression' &&
        isPlain(property.value),
    );
  }
  return literal(node) !== undefined;
}

/** JSX만 있는 문단은 문단 태그를 벗긴다. MDX 컴파일러가 하는 일과 같다. */
function unravel(tree: MdastRoot): void {
  visit(tree, 'paragraph', (node, index, parent) => {
    const children = node.children as { type: string; value?: string }[];
    const isJsx = (type: string) => type === 'mdxJsxTextElement' || type === 'mdxTextExpression';
    const isBlank = (child: { type: string; value?: string }) => child.type === 'text' && child.value?.trim() === '';
    if (!parent || index === undefined || !children.some((child) => isJsx(child.type))) return;
    if (!children.every((child) => isJsx(child.type) || isBlank(child))) return;
    const flow = children.filter((child) => !isBlank(child));
    for (const child of flow) child.type = child.type === 'mdxJsxTextElement' ? 'mdxJsxFlowElement' : 'mdxFlowExpression';
    parent.children.splice(index, 1, ...(flow as any[]));
    return index;
  });
}

function expressionOf(attribute: JsxAttribute): Expr | undefined {
  if (!attribute.value || typeof attribute.value === 'string') return undefined;
  return attribute.value.data?.estree?.body[0]?.expression;
}

/** 값이 그대로 적힌 식만 읽는다. 계산이 필요한 식은 undefined다. */
function literal(node: Expr | undefined): unknown {
  switch (node?.type) {
    case 'Literal':
      return node.regex || node.bigint ? undefined : node.value;
    case 'TemplateLiteral':
      return node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined;
    case 'UnaryExpression': {
      const value = literal(node.argument);
      return node.operator === '-' && typeof value === 'number' ? -value : undefined;
    }
    case 'ObjectExpression': {
      const entries: [string, unknown][] = [];
      for (const property of node.properties) {
        if (property.type !== 'Property' || property.computed) continue;
        entries.push([property.key.name ?? String(property.key.value), literal(property.value)]);
      }
      return Object.fromEntries(entries);
    }
    default:
      return undefined;
  }
}

function styleText(style: object): string {
  return Object.entries(style)
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number')
    .map(([name, value]) => `${name.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`)}: ${value}`)
    .join('; ');
}

function readProperties(node: JsxNode, imports: Map<string, string>): Properties {
  const properties: Properties = {};
  for (const attribute of node.attributes) {
    if (attribute.type !== 'mdxJsxAttribute' || !attribute.name) continue;
    const name = attribute.name === 'className' ? 'className' : find(html, attribute.name).property;
    if (attribute.value === null || attribute.value === undefined) {
      properties[name] = true;
      continue;
    }
    if (typeof attribute.value === 'string') {
      properties[name] = name === 'className' ? attribute.value.split(/\s+/) : attribute.value;
      continue;
    }
    const expression = expressionOf(attribute);
    const isSourceMember =
      expression?.type === 'MemberExpression' && !expression.computed && expression.property.name === 'src';
    const target = isSourceMember ? expression.object : expression;
    if (name === 'src' && target?.type === 'Identifier' && imports.has(target.name)) {
      properties.dataLocalSrc = imports.get(target.name);
      continue;
    }
    const value = literal(expression);
    if (name === 'style' && value && typeof value === 'object') properties.style = styleText(value);
    else if (name === 'className' && typeof value === 'string') properties.className = value.split(/\s+/);
    else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') properties[name] = value;
  }
  return properties;
}

export const placeholder = (label: string, isInline: boolean): Element => ({
  type: 'element',
  tagName: isInline ? 'span' : 'div',
  properties: { className: ['editor-placeholder'] },
  children: [{ type: 'text', value: `${label}: 미리보기에는 나오지 않습니다` }],
});

export function mdxHandlers(imports: Map<string, string>): Handlers {
  const element = (state: State, node: JsxNode): ElementContent | ElementContent[] => {
    const isInline = node.type === 'mdxJsxTextElement';
    const children = state.all(node as never) as ElementContent[];
    if (node.name === null) return children;
    const properties = readProperties(node, imports);
    if (node.name === 'Quote') {
      const type = properties.type;
      const className = type === 'center' || type === 'minimal' ? [`quote-${type}`] : undefined;
      return { type: 'element', tagName: 'blockquote', properties: { className }, children };
    }
    if (node.name === 'Image') {
      if (!properties.dataLocalSrc && typeof properties.src !== 'string') return placeholder('<Image>', isInline);
      return { type: 'element', tagName: 'img', properties, children: [] };
    }
    if (isComponent(node.name)) return placeholder(`<${node.name}>`, isInline);
    return { type: 'element', tagName: node.name.toLowerCase(), properties, children };
  };
  const expression = (_state: State, node: CodeNode): ElementContent | undefined => {
    const statement = node.data?.estree?.body[0];
    if (!statement) return undefined; // {/* 주석 */}
    const value = literal(statement.expression);
    if (typeof value === 'string' || typeof value === 'number') return { type: 'text', value: String(value) };
    if (value === null || typeof value === 'boolean') return undefined;
    return placeholder(`{${node.value}}`, node.type === 'mdxTextExpression');
  };
  return {
    mdxJsxFlowElement: element,
    mdxJsxTextElement: element,
    mdxFlowExpression: expression,
    mdxTextExpression: expression,
    mdxjsEsm: () => undefined,
  } as unknown as Handlers;
}
