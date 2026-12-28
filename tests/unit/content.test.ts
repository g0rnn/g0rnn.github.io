import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { load } from 'js-yaml';
import { applyFormat, imageMarkdown } from '../../src/editor/format.ts';
import { parsePost, serializePost, yamlString, type PostMeta } from '../../src/editor/frontmatter.ts';
import { detectKind, fitWithin, isAnimatedWebp, nextImageName, pngInfo, stripPngMetadata } from '../../src/editor/image-files.ts';
import { analyze, folderFile, renderPreview } from '../../src/editor/preview.ts';
import { canonicalTag, draftId, kstDate, RESERVED_SLUGS, slugError, suggestSlug } from '../../src/editor/rules.ts';

const root = join(import.meta.dirname, '../..');
const blog = join(root, 'src/content/blog');
const posts = readdirSync(blog, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap((entry) => ['index.md', 'index.mdx'].map((file) => ({ folder: entry.name, file, path: join(blog, entry.name, file) })))
  .filter(({ path }) => existsSync(path))
  .map((post) => ({ ...post, bytes: readFileSync(post.path) }));

const meta = (patch: Partial<PostMeta> = {}): PostMeta => ({ title: '제목', description: '', slug: '', date: '', tags: [], keywords: [], ...patch });
const frontmatterOf = (text: string) => load(/^---\n([\s\S]*?)\n---\n/.exec(text)![1]) as Record<string, unknown>;

test('기존 글을 읽고 그대로 다시 쓰면 바이트가 같다', () => {
  assert.ok(posts.length >= 10, `글을 ${posts.length}개만 찾았다`);
  for (const { folder, bytes } of posts) {
    const text = bytes.toString('utf8');
    const { meta: read, body } = parsePost(text);
    assert.ok(read.title && read.slug && /^\d{4}-\d{2}-\d{2}$/.test(read.date), folder);
    assert.ok(Buffer.from(serializePost(text, read, body), 'utf8').equals(bytes), folder);
    // 본문만 바꾸면 frontmatter는 한 글자도 바뀌지 않는다.
    const end = text.indexOf('\n---\n') + 5;
    const edited = serializePost(text, read, `${body}\n추가`);
    assert.equal(edited, `${text}\n추가`, folder);
    // 제목만 바꾸면 그 줄만 바뀐다.
    const renamed = serializePost(text, { ...read, title: '새 제목: "따옴표"' }, body);
    const changed = text.slice(0, end - 1).split('\n').filter((line, index) => renamed.split('\n')[index] !== line);
    assert.equal(changed.length, 1, folder);
    assert.ok(changed[0].startsWith('title:'), folder);
  }
});

test('특수문자가 든 값도 올바른 YAML로 쓴다', () => {
  const values = [
    'a: b', '# 해시', '- 목록', '"따옴표"', "it's", '{중괄호}', '[대괄호]', 'yes', 'null', '~', '2025-01-01', '123', '0x1f', '1e3', 'true',
    '끝 공백 ', ' 앞 공백', '줄\n바꿈', '역\\슬래시', '*별', '&앵커', '!태그', '%퍼센트', '@골뱅이', '`백틱`', 'a #b', 'a, b', '', '\u2028', '😀', '|', '>', '?', ': ', '---', '\ttab', '=', '<<', '1_000', '12:30:45',
  ];
  for (const value of values) {
    assert.equal((load(`k: ${yamlString(value)}\n`) as any).k, value, JSON.stringify(value));
    assert.deepEqual((load(`k: [${yamlString(value, true)}, x]\n`) as any).k, [value, 'x'], JSON.stringify(value));
    const text = serializePost('', meta({ title: value, description: value, tags: [value] }), '본문');
    const data = frontmatterOf(text);
    assert.equal(data.title, value);
    if (value) assert.deepEqual(data.tags, [value]);
    assert.equal(parsePost(text).body, '본문\n');
  }
});

test('기존 frontmatter의 여러 표기와 모르는 키를 지킨다', () => {
  const original = `---\n# 메모\ntitle: '작은따옴표'\ndescription: >-\n  접힌\n  설명\nslug: a-b\ndate: 2025-01-02\ntags:\n- Java\n- Spring # 주석\nkeywords: [\n  a, b\n]\ndraft: true\n\n# 끝\n---\n본문\n`;
  const { meta: read, body } = parsePost(original);
  assert.equal(read.description, '접힌 설명');
  assert.deepEqual(read.tags, ['Java', 'Spring']);
  assert.equal(serializePost(original, read, body), original);
  const edited = serializePost(original, { ...read, tags: ['Java'], keywords: ['c'] }, body);
  assert.equal(edited, original.replace('tags:\n- Java\n- Spring # 주석\n', 'tags: [Java]\n').replace('keywords: [\n  a, b\n]\n', 'keywords: [c]\n'));
});

test('CRLF와 BOM이 있는 글도 줄 끝을 지킨다', () => {
  const original = '\uFEFF---\r\ntitle: 제목\r\nslug: a\r\ndate: 2025-01-02\r\n---\r\n\r\n첫 줄\r\n둘째 줄\r\n';
  const { meta: read, body } = parsePost(original);
  assert.equal(body, '첫 줄\n둘째 줄\n');
  assert.equal(serializePost(original, read, body), original);
  assert.equal(serializePost(original, read, '첫 줄\n고침\n'), original.replace('둘째 줄', '고침'));
});

test('글 주소 규칙', () => {
  assert.equal(slugError('java-map-2', ['other']), null);
  for (const bad of ['', 'Java', '한글', 'a_b', '-a', 'a-', 'a--b', 'a/b', 'a b', 'java']) assert.ok(slugError(bad, ['java']), bad);
  for (const reserved of RESERVED_SLUGS) assert.ok(slugError(reserved, []), reserved);
  // 새 페이지를 만들면 예약 목록에도 넣어야 한다.
  const pages = readdirSync(join(root, 'src/pages')).map((name) => name.replace(/\..+$/, '')).filter((name) => !name.startsWith('['));
  assert.ok(pages.length >= 6);
  for (const page of pages) assert.ok(RESERVED_SLUGS.includes(page), `${page}가 예약 목록에 없다`);
  assert.equal(suggestSlug('Hello, World! 2'), 'hello-world-2');
  assert.equal(suggestSlug('자바 Map'), '');
});

test('태그와 날짜', () => {
  assert.equal(canonicalTag(' java ', ['Java']), 'Java');
  assert.equal(canonicalTag('spring-security', ['Spring Security']), 'Spring Security');
  assert.equal(canonicalTag('#New', ['Java']), 'New');
  const lateUtc = new Date('2026-12-28T15:30:05Z');
  assert.equal(kstDate(lateUtc), '2026-12-29');
  assert.equal(draftId(lateUtc), '20261229-003005');
});

test('이미지 이름은 확장자가 달라도 번호가 겹치지 않는다', () => {
  assert.equal(nextImageName([], 'png'), 'image-1.png');
  assert.equal(nextImageName(['image-1.webp', 'IMAGE-2.PNG', 'image-4.gif', 'a.png'], 'png'), 'image-3.png');
  assert.deepEqual(fitWithin(4800, 1200, 2400), { width: 2400, height: 600 });
  assert.deepEqual(fitWithin(100, 2400, 2400), { width: 100, height: 2400 });
});

function png(...chunks: [string, number[]][]): Uint8Array {
  const parts = chunks.map(([type, data]) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, Buffer.from(data), Buffer.alloc(4)]);
  });
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...parts]));
}

test('PNG 메타데이터만 지우고 그림은 그대로 둔다', () => {
  const header: [string, number[]] = ['IHDR', [0, 0, 1, 0, 0, 0, 0, 2, 8, 6, 0, 0, 0]];
  const dirty = png(header, ['tEXt', [1, 2]], ['eXIf', [9]], ['iTXt', [3]], ['tIME', [1]], ['gAMA', [0, 0, 0, 1]], ['IDAT', [5, 6]], ['IEND', []]);
  const trailing = new Uint8Array([...dirty, 1, 2, 3]);
  assert.deepEqual(stripPngMetadata(trailing), png(header, ['gAMA', [0, 0, 0, 1]], ['IDAT', [5, 6]], ['IEND', []]));
  assert.deepEqual(pngInfo(dirty), { width: 256, height: 2, animated: false, hasExif: true });
  assert.throws(() => stripPngMetadata(dirty.slice(0, -4)));
  for (const { folder } of posts) {
    for (const name of readdirSync(join(blog, folder)).filter((item) => item.endsWith('.png'))) {
      const bytes = new Uint8Array(readFileSync(join(blog, folder, name)));
      if (detectKind(bytes) === 'png') assert.equal(detectKind(stripPngMetadata(bytes)), 'png', name);
    }
  }
});

test('파일 내용으로 형식을 알아낸다', () => {
  const ascii = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));
  assert.equal(detectKind(ascii('\xff\xd8\xff\xe0')), 'jpeg');
  assert.equal(detectKind(ascii('GIF89a')), 'gif');
  assert.equal(detectKind(ascii('RIFF0000WEBPVP8X')), 'webp');
  assert.equal(detectKind(ascii('\0\0\0\x18ftypheic\0\0\0\0mif1heic')), 'heic');
  assert.equal(detectKind(ascii('\0\0\0\x18ftypavif\0\0\0\0mif1avif')), 'avif');
  assert.equal(detectKind(ascii('<?xml version="1.0"?>\n<svg xmlns="x">')), 'svg');
  assert.equal(detectKind(ascii('<html>')), 'unknown');
  assert.equal(isAnimatedWebp(ascii('RIFF0000WEBPVP8X0000\x02')), true);
});

test('서식 단추', () => {
  const apply = (text: string, kind: 'bold' | 'link' | 'code', start: number, end: number) => {
    const edit = applyFormat(kind, text, start, end);
    const result = text.slice(0, edit.start) + edit.insert + text.slice(edit.end);
    return [result, result.slice(edit.selectStart, edit.selectEnd)];
  };
  assert.deepEqual(apply('가 나 다', 'bold', 2, 3), ['가 **나** 다', '나']);
  assert.deepEqual(apply('가 **나** 다', 'bold', 4, 5), ['가 나 다', '나']);
  assert.deepEqual(apply('글', 'link', 0, 1), ['[글](https://)', 'https://']);
  assert.deepEqual(apply('https://a.b', 'link', 0, 11), ['[](https://a.b)', '']);
  assert.deepEqual(apply('a b', 'code', 0, 1), ['`a` b', 'a']);
  assert.deepEqual(apply('a\nb\n', 'code', 0, 4), ['```\na\nb\n```\n', '']);
  assert.deepEqual(apply('```\nx\n```', 'code', 0, 9)[0], '````\n```\nx\n```\n````');
  assert.equal(imageMarkdown('image-1.png', '대괄호 [a] {b}', false), '![대괄호 \\[a\\] {b}](./image-1.png)');
  assert.equal(imageMarkdown('image-1.png', '{b} <c>', true), '![\\{b\\} \\<c>](./image-1.png)');
});

test('이미지 문법을 코드 블록의 글자와 구분한다', async () => {
  const body = [
    "import { Image } from 'astro:assets';",
    "import img from './a b.png';",
    '',
    '<Image src={img} width={500} alt="설명" />',
    '',
    '![직접](./b.png)',
    '',
    '<Quote type="center">인용</Quote>',
    '',
    '```java',
    'import static org.junit.Assert.*;',
    'List<Dog> dogs = {};',
    '<Image src={none} />',
    '```',
    '',
    '`List<Dog>`',
    '',
    '<Chart data={load()} />',
    '',
    'export const Chart = 1',
  ].join('\n');
  const source = body.replace('\n\nexport const Chart = 1', '');
  const { blocks } = await renderPreview(source, true, (name) => `blob:${name}`);
  const html = blocks.join('');
  assert.match(html, /<img width="500" alt="설명" src="blob:a b.png">/);
  assert.match(html, /<blockquote class="quote-center">/);
  assert.match(html, /&#x3C;Chart>: 미리보기에는/);
  assert.match(html, /<code>List&#x3C;Dog><\/code>/);
  assert.doesNotMatch(html, /import \{ Image/);
});

const IMAGE = "import { Image } from 'astro:assets';\nimport a from './a.png';\n\n";
// 임시 복사본에서 astro build를 돌려 성패를 대조한 글이다. [형식, 본문, 막는 줄(없으면 통과)]
const CASES: [string, 'md' | 'mdx', string, number | null][] = [
  ['md: 평범한 글', 'md', 'a {b} <Foo> <div>\n\n![그림](./a.png) ![그림](a.png)', null],
  ['md: 폴더 밖 이미지', 'md', '글\n\n![e](../nope.png)', 3],
  ['md: 별칭 경로 이미지', 'md', '![e](@/x.png)', 1],
  ['md: 없는 이미지', 'md', '![e](./none.png)', 1],
  ['md: 참조로 쓴 없는 이미지', 'md', '![e][x]\n\n[x]: ./none.png', 1],
  ['md: 물음표가 붙은 이미지', 'md', '![e](./a.png?x=1)', 1],
  ['md: 이미지가 아닌 파일', 'md', '![e](./index.md)', 1],
  ['md: 주소의 % 표기 오류', 'md', '![e](https://a.b/%zz.png)', 1],
  ['md: 완성하지 않은 주소', 'md', '![e](https://)', 1],
  ['md: 외부와 절대 경로 이미지', 'md', '![e](https://a.b/c.png) ![e](/d.png) ![e](//x.com/a.png)', null],
  ['mdx: 허용하는 것 모두', 'mdx', `${IMAGE}{/* 주석 */}\n\n<figure>\n  <Image src={a} width={300} alt="설명" style={{ width: '100px' }} />\n</figure>\n\n<Quote type="center">인용 {'문자'} {1}</Quote>\n\n글 <br /> <span class="bg-green">**강조**</span> ![b](./a.png) <img src={a.src} alt="" />`, null],
  ['mdx: 문법 오류', 'mdx', '첫 줄\n\n글 { 열린', 3],
  ['mdx: 정의되지 않은 식', 'mdx', '첫 줄\n\n안녕 {name} 님', 3],
  ['mdx: 객체 식', 'mdx', '{{a: 1}}', 1],
  ['mdx: 계산하는 식', 'mdx', '{missing()}', 1],
  ['mdx: 안 쓰는 import의 없는 파일', 'mdx', "import b from './gone.png';\n\n본문", 1],
  ['mdx: 폴더 밖 import', 'mdx', "import b from '../gone.png';\n\n본문", 1],
  ['mdx: 다른 컴포넌트 import', 'mdx', "import X from './none.astro';\n\n<X />", 1],
  ['mdx: import 없는 Image', 'mdx', "import a from './a.png';\n\n<Image src={a} alt=\"a\" />", 3],
  ['mdx: import 없는 컴포넌트', 'mdx', '<Chart />', 1],
  ['mdx: 점이 든 컴포넌트', 'mdx', '<foo.bar />', 1],
  ['mdx: alt 없는 Image', 'mdx', `${IMAGE}<Image src={a} />`, 4],
  ['mdx: src 없는 Image', 'mdx', `${IMAGE}<Image alt="a" />`, 4],
  ['mdx: src가 문자열인 Image', 'mdx', `${IMAGE}<Image src="./a.png" alt="a" />`, 4],
  ['mdx: import하지 않은 그림', 'mdx', `${IMAGE}<Image src={b} alt="b" />`, 4],
  ['mdx: 너비가 숫자가 아닌 Image', 'mdx', `${IMAGE}<Image src={a} width="abc" alt="a" />`, 4],
  ['mdx: 펼친 속성', 'mdx', '<div {...props2}>a</div>', 1],
  ['mdx: 속성의 정의되지 않은 식', 'mdx', '<div class={name}>a</div>', 1],
  ['mdx: 같은 이름을 두 번 import', 'mdx', "import a from './a.png';\n\n글\n\nimport a from './a.png';", 5],
  ['mdx: export', 'mdx', 'export const x = missing;', 1],
  ['mdx: 없는 마크다운 이미지', 'mdx', '![e](./none.png)', 1],
  ['mdx: Astro 지시자', 'mdx', '<Quote client:load>a</Quote>', 1],
];

test('빌드가 깨지는 글은 줄 번호와 이유를 알려 준다', async () => {
  for (const [name, type, body, line] of CASES) {
    const { problems } = analyze(body, type === 'mdx', ['a.png']);
    if (line === null) assert.deepEqual(problems, [], name);
    else assert.equal(problems[0]?.line, line, `${name}: ${JSON.stringify(problems)}`);
    for (const { message } of problems) assert.match(message, /[가-힣]/, name);
  }
  assert.deepEqual((analyze("import a from './a.png';\n\n![b](./b.png)", true, ['a.png', 'b.png'])).images, ['a.png', 'b.png']);
  assert.equal(folderFile('./../x.png'), null);
});

test('미리보기는 코드를 실행하거나 위험한 HTML을 남기지 않는다', async () => {
  const attack = [
    '<script>alert(1)</script>',
    '<img src="x" onerror="alert(1)">',
    '<a href="javascript:alert(1)">a</a>',
    '<iframe src="https://a.b"></iframe>',
    '<svg><script>alert(1)</script></svg>',
    '<div style="position:fixed;background:url(https://a.b);width:10px" onclick="x()">b</div>',
    '<style>body{display:none}</style>',
    '[c](javascript:alert(1))',
  ].join('\n\n');
  for (const [source, isMdx] of [[attack, false], [attack.replace(/<style>.*<\/style>/, '').replace('alert(1)">', 'alert(1)" />').replace(/ style="[^"]*"/, " style={{ position: 'fixed', width: '10px' }}"), true]] as const) {
    const html = (await renderPreview(source, isMdx, () => null)).blocks.join('');
    assert.doesNotMatch(html, /<script|<iframe|<svg|<style|onerror|onclick|javascript:|position|url\(/, html);
    assert.match(html, /width: 10px/);
  }
});

test('기존 글을 모두 미리 볼 수 있고 필요한 이미지가 폴더에 있다', async () => {
  assert.ok(posts.length >= 10);
  for (const { folder, file, bytes } of posts) {
    const { body } = parsePost(bytes.toString('utf8'));
    const { blocks } = await renderPreview(body, file === 'index.mdx', (name) => `/x/${name}`);
    const { images, problems } = analyze(body, file === 'index.mdx', readdirSync(join(blog, folder)));
    assert.ok(blocks.length > 0, folder);
    assert.deepEqual(problems, [], folder);
    for (const name of images) assert.ok(existsSync(join(blog, folder, name)), `${folder}/${name}`);
    assert.doesNotMatch(blocks.join(''), /editor-placeholder/, folder);
  }
});
