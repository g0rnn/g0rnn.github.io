import { join } from 'node:path';
import type { Page } from '@playwright/test';
import sharp from 'sharp';
import { root } from './build.ts';
import { expect, login, shot, test } from './fixtures.ts';

const body = (page: Page) => page.getByRole('textbox', { name: '본문(마크다운)' });
const title = (page: Page) => page.getByRole('textbox', { name: '제목', exact: true });
const preview = (page: Page) => page.getByRole('region', { name: '미리보기' });
const status = (page: Page) => page.locator('[data-ref=status]');
const notice = (page: Page) => page.locator('[data-ref=notice]');
const publishDialog = (page: Page) => page.getByRole('dialog', { name: '발행' });
const LOCAL_SAVED = /이 브라우저에 저장됨/;

const photo = () =>
  sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#4a7bd0' } })
    .withExif({ IFD0: { Artist: 'secret-person' }, IFD3: { GPSLatitude: '37/1 0/1 0/1' } })
    .jpeg()
    .toBuffer();

async function writeNew(page: Page, name: string, text: string): Promise<void> {
  await page.getByRole('button', { name: '새 글 쓰기' }).click();
  await title(page).fill(name);
  await body(page).fill(text);
}

async function fillPublish(page: Page, slug: string): Promise<void> {
  await page.getByRole('button', { name: '발행', exact: true }).click();
  const dialog = publishDialog(page);
  await dialog.getByLabel('글 주소').fill(slug);
  await dialog.getByLabel('설명').fill('설명: "따옴표"와 #해시');
}
const submit = (page: Page) => publishDialog(page).getByRole('button', { name: '발행', exact: true }).click();

test('로그인, 새 글, 이미지, 임시저장, 다른 기기에서 불러오기, 발행', async ({ page, github, device }) => {
  await page.goto('/write/');
  await expect(page.getByRole('button', { name: 'GitHub로 로그인' })).toBeVisible();
  await expect(page.getByRole('button', { name: '새 글 쓰기' })).toBeHidden();
  await shot(page, '01-login');
  await login(page);
  await expect(page).toHaveURL('http://localhost:4329/write/'); // 해시에 있던 세션을 바로 지운다.
  await expect(page.getByRole('link', { name: 'HashMap vs TreeMap' })).toBeVisible();
  await expect(page.locator('[data-ref=postList] li')).toHaveCount(10);
  await expect(page.getByText('임시글이 없습니다.')).toBeVisible();

  await writeNew(page, '웹에서 쓴 글', '## 첫 제목\n\n본문 **굵게**\n\n```java title="A.java"\nList<Dog> dogs = null;\n```\n\n');
  await expect(preview(page).locator('h2#첫-제목')).toBeVisible();
  await expect(preview(page).locator('.code-title')).toHaveText('A.java');
  await expect(preview(page).locator('.astro-code span[style*="--shiki-light:#D73A49"]').first()).toBeVisible();

  await body(page).evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(node.value.length, node.value.length));
  await page.locator('input[type=file]').setInputFiles([{ name: 'IMG_1.jpg', mimeType: 'image/jpeg', buffer: await photo() }]);
  const images = page.getByRole('dialog', { name: '이미지 넣기' });
  await images.getByLabel(/이미지 설명/).fill('파란 사진');
  await images.getByRole('button', { name: '넣기' }).click();
  await expect(body(page)).toHaveValue(/!\[파란 사진\]\(\.\/image-1\.webp\)/);
  await expect.poll(() => preview(page).locator('img[alt="파란 사진"]').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(2400);

  await body(page).press('ControlOrMeta+s');
  await expect(status(page)).toHaveText(/^임시저장됨/);
  const [draft] = github.drafts();
  expect(draft).toMatch(/^drafts\/\d{8}-\d{6}$/);
  await expect(page).toHaveURL(new RegExp(`\\?draft=${draft.slice(7)}$`));

  const other = await device();
  await login(other);
  await other.getByRole('link', { name: '웹에서 쓴 글' }).click();
  await expect(title(other)).toHaveValue('웹에서 쓴 글');
  await expect(body(other)).toHaveValue(await body(page).inputValue());
  await expect.poll(() => preview(other).locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(2400);

  await other.getByRole('button', { name: '발행', exact: true }).click();
  const dialog = publishDialog(other);
  await dialog.getByLabel('글 주소').fill('java-hashmap-vs-treemap');
  await submit(other);
  await expect(dialog.getByText('이미 다른 글이 쓰는 주소입니다.')).toBeVisible();
  await expect(dialog.getByText('설명을 입력해 주세요.')).toBeVisible();
  await dialog.getByLabel('글 주소').fill('written-on-web');
  await dialog.getByLabel('설명').fill('웹 편집기로 쓴 글: 첫 번째');
  await dialog.getByLabel('태그').fill('java');
  await dialog.getByLabel('태그').press('Enter');
  await expect(dialog.getByRole('button', { name: 'Java 태그 빼기' })).toBeVisible();
  await shot(other, '06-publish');
  await submit(other);
  await expect(notice(other)).toContainText('1분 안팎');
  await expect(notice(other).getByRole('link')).toHaveAttribute('href', 'https://g0rnn.github.io/written-on-web/');
  await shot(other, '09-published');

  expect(github.drafts()).toEqual([]);
  const folder = [...github.files('main').keys()].filter((path) => path.includes('written-on-web')).sort();
  expect(folder.map((path) => path.replace(/^.*\/\d{4}-\d{2}-\d{2}-/, ''))).toEqual(['written-on-web/image-1.webp', 'written-on-web/index.md']);
  expect(github.read('main', folder[1])).toMatch(/^---\ntitle: 웹에서 쓴 글\ndescription: "웹 편집기로 쓴 글: 첫 번째"\nslug: written-on-web\ndate: \d{4}-\d{2}-\d{2}\ntags: \[Java\]\nkeywords: \[Java\]\n---\n\n## 첫 제목/);
  const image = github.blobs.get(github.files('main').get(folder[0])!)!;
  const { format, width, height, exif } = await sharp(image).metadata();
  expect({ format, width, height, exif }).toEqual({ format: 'webp', width: 2400, height: 1200, exif: undefined });
  expect(image.includes('secret-person')).toBe(false);
});

test('기존 .mdx 글을 수정하고 미리보기가 실제 글과 같다', async ({ page, github }) => {
  const slug = 'tech-course-application-test';
  const path = 'src/content/blog/2025-10-26-application-test/index.mdx';
  const original = github.read('main', path)!;
  await login(page, `/write/?edit=${slug}`);
  await expect(title(page)).toHaveValue('시간 제한이 있는 테스트 메서드를 알아보자');
  await expect(preview(page).locator('img')).toHaveCount(5);
  await expect.poll(() => preview(page).locator('img').evaluateAll((nodes) => nodes.every((img) => (img as HTMLImageElement).naturalWidth > 0))).toBe(true);
  await expect(page.locator('.editor-placeholder')).toHaveCount(0);

  const visible = (selector: string) => page.locator(selector).evaluate((node) => (node as HTMLElement).innerText.replace(/\s+/g, ' ').trim());
  const previewText = await visible('[data-ref=preview]');
  await shot(page, '10-preview');
  await page.goto(`/${slug}/`);
  expect(previewText).toBe(await visible('.prose'));
  await shot(page, '10-real');

  // 로그인한 브라우저에만 보이는 입구
  await expect(page.getByRole('navigation').getByRole('link', { name: 'write' })).toBeVisible();
  await shot(page, '11-post-logged-in');
  await page.getByRole('link', { name: '수정' }).click();
  await expect(body(page)).toHaveValue(/import \{ Image \}/);
  await body(page).evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(node.value.length, node.value.length));
  await body(page).pressSequentially('\n덧붙인 문장\n');

  await page.getByRole('button', { name: '발행', exact: true }).click();
  await expect(publishDialog(page).getByLabel('글 주소')).toBeHidden();
  await expect(publishDialog(page)).toContainText(`g0rnn.github.io/${slug}/`);
  await expect(publishDialog(page).getByLabel('날짜')).toHaveValue('2025-10-26');
  await expect(publishDialog(page).getByLabel('날짜')).toHaveAttribute('readonly', '');
  await submit(page);
  await expect(notice(page)).toContainText('발행했습니다');
  expect(github.read('main', path)).toBe(`${original}\n덧붙인 문장\n`);
});

test('방문자의 화면에는 편집기 흔적이 없다', async ({ page }) => {
  await page.goto('/java-hashmap-vs-treemap/');
  await expect(page.getByRole('link', { name: 'write' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '수정' })).toHaveCount(0);
  const scripts = await page.evaluate(() => performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => /preview|write|shiki/.test(name)));
  expect(scripts).toEqual([]);
});

test('GA는 편집기에 로그인하지 않은 브라우저에서만 싣는다', async ({ page, device }) => {
  // 진짜 구글에 닿지 않게 가로채고 요청 수만 센다.
  const visit = async (target: Page) => {
    const requests: string[] = [];
    await target.route('https://www.googletagmanager.com/**', (route) => {
      requests.push(route.request().url());
      return route.fulfill({ contentType: 'text/javascript', body: '' });
    });
    await target.goto('/java-hashmap-vs-treemap/');
    return requests;
  };
  const layer = (target: Page) =>
    target.evaluate(() => (window as { dataLayer?: IArguments[] }).dataLayer?.map((args) => [args[0], String(args[1])]));

  const requests = await visit(page);
  await expect.poll(() => requests).toEqual(['https://www.googletagmanager.com/gtag/js?id=G-C8J1C26M0C']);
  expect(await layer(page)).toEqual([
    ['js', expect.any(String)],
    ['config', 'G-C8J1C26M0C'],
  ]);

  await page.evaluate(() => localStorage.setItem('gornn.session', '{}'));
  requests.length = 0;
  await page.reload(); // load는 덧붙인 async 스크립트까지 기다린다.
  expect(requests).toEqual([]);
  await expect(page.locator('script[src*=googletagmanager]')).toHaveCount(0);
  expect(await layer(page)).toBeUndefined();

  // localStorage 접근이 막힌 방문자도 센다.
  const blocked = await device();
  await blocked.addInitScript(() =>
    Object.defineProperty(window, 'localStorage', {
      get: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
    }),
  );
  const blockedRequests = await visit(blocked);
  await expect.poll(() => blockedRequests.length).toBe(1);
  expect((await layer(blocked))?.map(([command]) => command)).toEqual(['js', 'config']);
});

test('수정하는 동안 원본이 바뀌면 묻고, 고른 대로 한다', async ({ page, github }) => {
  const path = 'src/content/blog/2026-04-19/index.mdx';
  const original = github.read('main', path)!;
  await login(page, '/write/?edit=web-image-optimization');
  await body(page).fill('내가 고친 글');
  github.push('main', { [path]: original.replace('Raster', 'RASTER') });
  await page.getByRole('button', { name: '발행', exact: true }).click();
  await submit(page);
  const dialog = page.getByRole('dialog', { name: '수정하는 동안 원본 글이 바뀌었습니다' });
  await expect(dialog).toBeVisible();
  await dialog.getByText('지금 사이트에 있는 글 보기').click();
  await expect(dialog.getByRole('textbox')).toHaveValue(/RASTER/);
  await shot(page, '07-conflict');
  expect(github.read('main', path)).toContain('RASTER');

  // 취소하면 쓰던 글이 그대로 있다.
  await dialog.getByRole('button', { name: '취소' }).click();
  await expect(body(page)).toHaveValue('내가 고친 글');

  // 최신 글을 열어도 쓰던 글은 이 브라우저에 남는다.
  await page.getByRole('button', { name: '발행', exact: true }).click();
  await submit(page);
  await dialog.getByRole('button', { name: '최신 글 열기' }).click();
  await expect(body(page)).not.toHaveValue('내가 고친 글');
  await page.getByRole('button', { name: '목록' }).click();
  await page.locator('[data-ref=localList]').getByRole('link').click();
  await expect(body(page)).toHaveValue('내가 고친 글');

  await page.getByRole('button', { name: '발행', exact: true }).click();
  await submit(page);
  await dialog.getByRole('button', { name: '지금 글로 덮어쓰기' }).click();
  await expect(notice(page)).toContainText('발행했습니다');
  expect(github.read('main', path)).toContain('내가 고친 글');
});

test('로그인이 만료되면 글을 지키고, 다시 로그인하면 이어서 쓴다', async ({ page, github }) => {
  await login(page);
  await writeNew(page, '만료되는 글', '사라지면 안 되는 본문');
  await page.locator('input[type=file]').setInputFiles(join(root, 'src/content/blog/2025-07-21-fcm/code1.png'));
  await page.getByRole('dialog', { name: '이미지 넣기' }).getByRole('button', { name: '넣기' }).click();
  await expect(body(page)).toHaveValue(/image-1\.png/);
  const text = await body(page).inputValue();

  // access는 만료됐고, refresh token도 더는 쓸 수 없다.
  github.tokens.clear();
  await page.getByRole('button', { name: '임시저장' }).click();
  await expect(notice(page)).toContainText('로그인이 만료되었습니다');
  await expect(body(page)).toHaveValue(text);
  await expect(preview(page).locator('img')).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight), '알림이 떠도 화면 안에 들어온다').toBeLessThanOrEqual(0);
  await shot(page, '08-expired');
  await notice(page).getByRole('button', { name: '다시 로그인' }).click();
  await expect(notice(page)).toBeHidden(); // 로그인하고 새로 열린 화면이다.
  await expect(title(page)).toHaveValue('만료되는 글');
  await expect(body(page)).toHaveValue(text);
  await expect.poll(() => preview(page).locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await page.getByRole('button', { name: '임시저장' }).click();
  await expect(status(page)).toHaveText(/^임시저장됨/);
  expect(github.drafts()).toHaveLength(1);
});

test('access만 만료되면 알아서 갱신한다', async ({ page, github }) => {
  github.accessSeconds = 60;
  await login(page);
  await expect(page.locator('[data-ref=postList] li')).toHaveCount(10);
  expect(github.refreshes).toBeGreaterThan(0);
  await expect(notice(page)).toBeHidden();
});

test('새로고침하면 자동 저장한 글을 복구할지 묻는다', async ({ page }) => {
  await login(page);
  await writeNew(page, '저장 안 한 글', '자동 저장');
  await expect(status(page)).toHaveText(LOCAL_SAVED);
  await page.reload();
  const dialog = page.getByRole('dialog', { name: '이 브라우저에 남은 글이 있습니다' });
  await dialog.getByRole('button', { name: '복구하기' }).click();
  await expect(body(page)).toHaveValue('자동 저장');
  await page.goBack();
  await expect(page.locator('[data-ref=localList]').getByRole('link', { name: '저장 안 한 글' })).toBeVisible();
  const row = page.locator('[data-ref=localList] li');
  await row.getByRole('button', { name: '삭제' }).click();
  await expect(row).toContainText('정말 삭제할까요?');
  await row.getByRole('button', { name: '삭제' }).click();
  await expect(page.locator('[data-ref=localSection]')).toBeHidden();
});

test('네트워크가 끊겨도 글이 남고, 다시 누르면 저장된다', async ({ page, context, github }) => {
  await login(page);
  await writeNew(page, '끊긴 글', '본문');
  await expect(preview(page).locator('p').last()).toHaveText('본문');
  await context.setOffline(true);
  await page.getByRole('button', { name: '임시저장' }).click();
  await expect(notice(page)).toContainText('네트워크에 연결하지 못했습니다');
  await expect(status(page)).toHaveText(LOCAL_SAVED);
  await context.setOffline(false);
  await page.getByRole('button', { name: '임시저장' }).click();
  await expect(status(page)).toHaveText(/^임시저장됨/);
  expect(github.drafts()).toHaveLength(1);
});

test('다른 기기에서 저장한 임시글과 겹치면 묻는다', async ({ page, github, device }) => {
  await login(page);
  await writeNew(page, '두 기기', '첫 기기');
  await page.getByRole('button', { name: '임시저장' }).click();
  await expect(status(page)).toHaveText(/^임시저장됨/);
  const other = await device();
  await login(other, new URL(page.url()).pathname + new URL(page.url()).search);
  await body(other).fill('둘째 기기');
  await other.getByRole('button', { name: '임시저장' }).click();
  await expect(status(other)).toHaveText(/^임시저장됨/);

  await body(page).fill('첫 기기에서 더 씀');
  await page.getByRole('button', { name: '임시저장' }).click();
  const dialog = page.getByRole('dialog', { name: '다른 곳에서 이 임시글을 저장했습니다' });
  await dialog.getByRole('button', { name: '지금 글로 저장' }).click();
  await expect(status(page)).toHaveText(/^임시저장됨/);
  expect(github.drafts()).toHaveLength(1);
  const [draft] = github.drafts();
  expect(github.read(draft, `src/content/blog/${draft.slice(7)}/index.md`)).toContain('첫 기기에서 더 씀');

  await page.getByRole('button', { name: '목록' }).click();
  const row = page.locator('[data-ref=draftList] li');
  await row.getByRole('button', { name: '삭제' }).click();
  await row.getByRole('button', { name: '삭제' }).click();
  await expect(page.getByText('임시글이 없습니다.')).toBeVisible();
  expect(github.drafts()).toEqual([]);
});

test('임시글 삭제만 실패하면 발행은 됐다고 알린다', async ({ page, github }) => {
  await login(page);
  await writeNew(page, '삭제 실패', '본문');
  await page.getByRole('button', { name: '임시저장' }).click();
  await expect(status(page)).toHaveText(/^임시저장됨/);
  github.before = ({ method }) => (method === 'DELETE' ? new Response('{}', { status: 500 }) : undefined);
  await fillPublish(page, 'delete-fails');
  await submit(page);
  await expect(notice(page)).toContainText('발행은 됐지만 임시글을 지우지 못했습니다');
  github.before = () => {};
  await notice(page).getByRole('button', { name: '임시글 지우기' }).click();
  await expect(notice(page)).toContainText('임시글도 지웠습니다');
  expect(github.drafts()).toEqual([]);
});

test('사이트 빌드를 깨는 글은 발행하지 않는다', async ({ page, github }) => {
  const head = github.refs.get('heads/main');
  await login(page, '/write/?edit=recap-yumyum');
  await body(page).fill('닫지 않은 { 괄호\n\n![없음](./none.png)');
  await expect(preview(page).getByRole('alert')).toContainText('MDX 문법 오류');
  await page.getByRole('button', { name: '발행', exact: true }).click();
  await submit(page);
  await expect(publishDialog(page).getByRole('alert')).toContainText('MDX 문법 오류');
  expect(github.refs.get('heads/main')).toBe(head);
});

test('한글 조합 중에 단축키와 미리보기가 글자를 깨뜨리지 않는다', async ({ page, context }) => {
  await login(page);
  await page.getByRole('button', { name: '새 글 쓰기' }).click();
  await title(page).fill('조합');
  await body(page).focus();
  const cdp = await context.newCDPSession(page);
  for (const text of ['ㅎ', '하', '한']) {
    await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    await page.waitForTimeout(250); // 조합하는 동안 미리보기가 돈다.
  }
  await page.keyboard.press('ControlOrMeta+b');
  await cdp.send('Input.insertText', { text: '한' });
  for (const text of ['ㄱ', '그', '글']) await cdp.send('Input.imeSetComposition', { text, selectionStart: 1, selectionEnd: 1 });
  await cdp.send('Input.insertText', { text: '글' });
  await expect(body(page)).toHaveValue(/^(\*\*)?한글(\*\*)?$/);
  await expect(preview(page).locator('.prose')).toHaveText('한글');
});

test('서식 단추, 붙여넣기, 끌어다 놓기와 실행 취소', async ({ page }) => {
  await login(page);
  await writeNew(page, '서식', '단어');
  await body(page).press('ControlOrMeta+a');
  await page.getByRole('button', { name: '굵게' }).click();
  await expect(body(page)).toHaveValue('**단어**');
  await body(page).press('ControlOrMeta+z');
  await expect(body(page)).toHaveValue('단어');

  const png = (await sharp({ create: { width: 2600, height: 10, channels: 4, background: '#0a0' } }).png().toBuffer()).toString('base64');
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>').toString('base64');
  const drop = (type: 'paste' | 'drop', data: string, name: string) =>
    body(page).evaluate((node, [kind, base64, fileName]) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], fileName));
      const init = { bubbles: true, cancelable: true };
      node.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { ...init, clipboardData: transfer }) : new DragEvent('drop', { ...init, dataTransfer: transfer }));
    }, [type, data, name]);
  const insert = page.getByRole('dialog', { name: '이미지 넣기' }).getByRole('button', { name: '넣기' });
  await drop('paste', png, 'a.png');
  await insert.click();
  await expect(body(page)).toHaveValue(/image-1\.png/);
  await expect.poll(() => preview(page).locator('img').first().evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(2400);
  await drop('drop', svg, 'b.svg');
  await insert.click();
  await expect(body(page)).toHaveValue(/image-2\.svg/);

  // Chrome은 HEIC를 열지 못한다.
  await drop('drop', Buffer.from('\0\0\0\x18ftypheic\0\0\0\0mif1heic', 'latin1').toString('base64'), 'c.heic');
  await expect(notice(page)).toContainText('HEIC 사진을 열 수 없습니다');
});

/** 커밋 요청을 늦춰 저장이나 발행이 오래 걸리게 한다. 돌려준 함수를 부르면 이어진다. */
async function holdCommits(page: Page, fail = false): Promise<() => void> {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/gh/git/commits', async (route) => {
    await gate;
    await (fail ? route.abort() : route.continue());
  });
  return release;
}
const localRecords = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<{ body: string; draft: { id: string } | null }[]>((resolve, reject) => {
        const request = indexedDB.open('gornn-editor');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const all = request.result.transaction('docs').objectStore('docs').getAll();
          all.onsuccess = () => {
            request.result.close();
            resolve(all.result);
          };
        };
      }),
  );

test('저장이 끝나기 전에 같은 글을 다시 열어 더 써도 남는다', async ({ page, github }) => {
  await login(page);
  await writeNew(page, '경합', '처음');
  await expect(status(page)).toHaveText(LOCAL_SAVED);
  const release = await holdCommits(page);
  await page.getByRole('button', { name: '임시저장' }).click();
  await expect(status(page)).toHaveText('임시저장 중…');
  await page.getByRole('button', { name: '목록' }).click();
  await page.locator('[data-ref=localList]').getByRole('link').click();
  await expect(body(page)).toHaveValue('처음');
  await body(page).fill('처음 그리고 새로 쓴 문장');
  release();
  await expect.poll(() => github.drafts().length).toBe(1);
  await expect(status(page)).toHaveText(LOCAL_SAVED);
  const [draft] = github.drafts();
  await expect.poll(async () => (await localRecords(page)).map((item) => [item.body, item.draft?.id])).toEqual([['처음 그리고 새로 쓴 문장', draft.slice(7)]]);

  // 끝난 저장을 알고 있으므로 충돌을 묻거나 임시글을 하나 더 만들지 않는다.
  await page.getByRole('button', { name: '임시저장' }).click();
  await expect(status(page)).toHaveText(/^임시저장됨/);
  expect(github.drafts()).toEqual([draft]);
  expect(github.read(draft, `src/content/blog/${draft.slice(7)}/index.md`)).toContain('새로 쓴 문장');
  await expect.poll(() => localRecords(page)).toEqual([]);
});

test('저장하는 동안 첫 화면에 있으면 목록이 새로 바뀐다', async ({ page }) => {
  await login(page);
  await writeNew(page, '뒤에서 저장', '본문');
  await expect(status(page)).toHaveText(LOCAL_SAVED);
  const release = await holdCommits(page);
  await page.getByRole('button', { name: '임시저장' }).click();
  await page.getByRole('button', { name: '목록' }).click();
  await expect(page.locator('[data-ref=localList]').getByRole('link')).toHaveCount(1);
  release();
  await expect(page.locator('[data-ref=draftList]').getByRole('link', { name: '뒤에서 저장' })).toBeVisible();
  await expect(page.locator('[data-ref=localSection]')).toBeHidden();
});

for (const fail of [false, true]) {
  test(`발행하는 동안 화면을 옮겨도 ${fail ? '실패했다고' : '성공했다고'} 알린다`, async ({ page, github }) => {
    await login(page);
    await writeNew(page, '옮긴 글', '본문');
    await expect(status(page)).toHaveText(LOCAL_SAVED);
    await fillPublish(page, 'moved-away');
    const release = await holdCommits(page, fail);
    await submit(page);
    await expect(publishDialog(page).getByText('발행 중…')).toBeVisible();
    await page.goBack();
    await expect(publishDialog(page)).toBeHidden();
    const result = page.locator('[data-ref=result]');
    await expect(result).toContainText('발행하는 중입니다');
    // 다른 글을 여는 중이어도 결과가 지워지지 않는다.
    await page.getByRole('link', { name: 'HashMap vs TreeMap' }).click();
    await expect(title(page)).toHaveValue('HashMap vs TreeMap');
    release();
    if (fail) {
      await expect(result).toContainText('"옮긴 글"');
      await expect(result).toContainText('발행하지 못했습니다');
      await shot(page, 'result-fail');
      await result.getByRole('button', { name: '글 열기' }).click();
      await expect(body(page)).toHaveValue('본문');
      await expect(body(page)).toBeEditable();
    } else {
      await expect(result).toContainText('발행했습니다');
      await expect(result.getByRole('link')).toHaveAttribute('href', 'https://g0rnn.github.io/moved-away/');
      await expect(title(page)).toHaveValue('HashMap vs TreeMap');
      await shot(page, 'result-success');
      expect(await localRecords(page)).toEqual([]);
      await result.getByRole('button', { name: '닫기' }).click();
      await expect(result).toBeHidden();
    }
    expect([...github.files('main').keys()].some((path) => path.includes('moved-away'))).toBe(!fail);
  });
}

test('발행 중인 글을 다시 열면 고칠 수 없고, 끝나면 결과를 보여 준다', async ({ page }) => {
  await login(page);
  await writeNew(page, '다시 연 글', '본문');
  await expect(status(page)).toHaveText(LOCAL_SAVED);
  await fillPublish(page, 'reopened');
  const release = await holdCommits(page);
  await submit(page);
  await expect(publishDialog(page).getByText('발행 중…')).toBeVisible();
  await page.goBack();
  await page.locator('[data-ref=localList]').getByRole('link').click();
  await expect(status(page)).toHaveText('발행 중…');
  await expect(body(page)).not.toBeEditable();
  release();
  await expect(page.locator('[data-ref=result], [data-ref=notice]').filter({ hasText: '발행했습니다' })).toBeVisible();
  await expect(page.getByRole('button', { name: '새 글 쓰기' })).toBeVisible();
  expect(await localRecords(page)).toEqual([]);
});

test('새 글의 날짜를 고쳐 발행한다', async ({ page, github }) => {
  await login(page);
  await writeNew(page, '날짜', '본문');
  await fillPublish(page, 'dated');
  const date = publishDialog(page).getByLabel('날짜');
  const today = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
  await expect(date).toHaveValue(today);
  await date.fill('');
  await submit(page);
  await expect(publishDialog(page).getByText('올바른 날짜를 입력해 주세요.')).toBeVisible();
  await date.fill('2026-03-04');
  await shot(page, 'publish-desktop');
  await submit(page);
  await expect(notice(page)).toContainText('발행했습니다');
  expect(github.read('main', 'src/content/blog/2026-03-04-dated/index.md')).toContain('\ndate: 2026-03-04\n');
});

test('빌드가 깨질 곳을 줄 번호로 알려 주고 그 줄로 옮겨 준다', async ({ page, github }) => {
  const head = github.refs.get('heads/main');
  await login(page, '/write/?edit=recap-yumyum');
  await expect(body(page)).not.toHaveValue('');
  await body(page).fill("import a from './gone.png'\n\n안녕 {name} 님");
  await page.getByRole('button', { name: '발행', exact: true }).click();
  await submit(page);
  const alert = publishDialog(page).getByRole('alert');
  await expect(alert).toContainText('1번째 줄');
  await expect(alert).toContainText('gone.png');
  await shot(page, 'build-problems');
  await alert.getByRole('button', { name: /3번째 줄/ }).click();
  await expect(publishDialog(page)).toBeHidden();
  expect(await body(page).evaluate((node: HTMLTextAreaElement) => node.value.slice(node.selectionStart, node.selectionEnd))).toBe('안녕 {name} 님');
  expect(github.refs.get('heads/main')).toBe(head);
});

test('로그인하면 헤더에 write가 바로 보이고 로그아웃하면 사라진다', async ({ page }) => {
  const entry = page.getByRole('navigation').getByRole('link', { name: 'write' });
  await page.goto('/write/');
  await expect(entry).toHaveCount(0);
  await login(page);
  await expect(entry).toBeVisible();
  await expect(page.locator('[data-ref=postList] li')).toHaveCount(10);
  await shot(page, 'home-after-login');
  await page.reload();
  await expect(entry).toHaveCount(1);
  await page.getByRole('button', { name: '로그아웃' }).click();
  await expect(entry).toHaveCount(0);
});

test('모바일 발행 창에서 긴 글 주소를 끝까지 볼 수 있다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await writeNew(page, '긴 주소', '본문');
  const slug = 'a-very-long-address-that-does-not-fit-on-a-small-phone-screen-in-one-line';
  await fillPublish(page, slug);
  const address = publishDialog(page).getByText(`g0rnn.github.io/${slug}/`);
  await expect(address).toBeVisible();
  expect(await address.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await publishDialog(page).evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await shot(page, 'publish-mobile');
});

test('받아 둔 저장소 내용만 정리하고 글 기록은 지우지 않는다', async ({ page }) => {
  await login(page);
  await writeNew(page, '남아야 하는 글', '본문');
  await expect(status(page)).toHaveText(LOCAL_SAVED);
  const count = () =>
    page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const request = indexedDB.open('gornn-editor');
          request.onsuccess = () => {
            const all = request.result.transaction('cache').objectStore('cache').count();
            all.onsuccess = () => {
              request.result.close();
              resolve(all.result);
            };
          };
        }),
    );
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open('gornn-editor');
        request.onsuccess = () => {
          const transaction = request.result.transaction('cache', 'readwrite');
          for (let i = 0; i < 1000; i += 1) transaction.objectStore('cache').put({ key: `old:${i}`, value: i, size: 1, usedAt: i });
          transaction.oncomplete = () => {
            request.result.close();
            resolve();
          };
        };
      }),
  );
  expect(await count()).toBeGreaterThan(1000);
  await page.getByRole('button', { name: '목록' }).click();
  await page.getByRole('link', { name: 'HashMap vs TreeMap' }).click(); // 이미지를 새로 받아 둔다.
  await expect.poll(count).toBeLessThanOrEqual(300);
  expect(await localRecords(page)).toHaveLength(1);
});

test('이전 버전에서 저장한 글 기록이 그대로 남는다', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open('gornn-editor', 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('docs', { keyPath: 'localId' });
          request.result.createObjectStore('cache');
        };
        request.onsuccess = () => {
          const transaction = request.result.transaction(['docs', 'cache'], 'readwrite');
          const meta = { title: '예전 글', description: '', slug: '', date: '', tags: [], keywords: [] };
          const doc = { localId: 'old', kind: 'new', folder: null, file: 'index.md', original: '', baseSha: null, meta, body: '예전 본문', images: [], draft: null };
          transaction.objectStore('docs').put({ ...doc, savedAt: 1 });
          transaction.objectStore('cache').put('값', 'meta:x');
          transaction.oncomplete = () => {
            request.result.close();
            resolve();
          };
        };
      }),
  );
  await login(page);
  await page.getByRole('link', { name: '예전 글' }).click();
  await expect(body(page)).toHaveValue('예전 본문');
});

test('권한이 없는 계정은 안내만 본다', async ({ page, github }) => {
  github.userId = 1;
  await page.goto('/write/');
  await page.getByRole('button', { name: 'GitHub로 로그인' }).click();
  await expect(notice(page)).toHaveText('글을 쓸 권한이 없습니다.');
  await expect(page.getByRole('button', { name: 'GitHub로 로그인' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('gornn.session'))).toBeNull();
  expect(page.url()).not.toContain('auth_error');
});

test('화면 모양', async ({ page, github }) => {
  github.push('main', {});
  await login(page);
  await writeNew(page, '쓰다 만 글', '본문');
  await page.getByRole('button', { name: '임시저장' }).click();
  await expect(status(page)).toHaveText(/^임시저장됨/);
  await writeLocalOnly(page);
  await shot(page, '02-home');

  await page.getByRole('link', { name: 'HashMap vs TreeMap' }).click();
  await expect.poll(() => preview(page).locator('img').evaluateAll((nodes) => nodes.length > 2 && nodes.every((img) => (img as HTMLImageElement).naturalWidth > 0))).toBe(true);
  await shot(page, '03-edit-light');
  await page.getByRole('button', { name: 'Toggle theme' }).click();
  await shot(page, '04-edit-dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(preview(page)).toBeHidden();
  await shot(page, '05-mobile-write');
  await page.getByRole('tab', { name: '미리보기' }).click();
  await expect(preview(page)).toBeVisible();
  await expect(body(page)).toBeHidden();
  await shot(page, '05-mobile-preview');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '가로로 넘치지 않는다').toBe(true);
});

async function writeLocalOnly(page: Page): Promise<void> {
  await page.getByRole('button', { name: '목록' }).click();
  await writeNew(page, '브라우저에만 있는 글', '본문');
  await expect(status(page)).toHaveText(LOCAL_SAVED);
  await page.getByRole('button', { name: '목록' }).click();
  await expect(page.locator('[data-ref=postList] li')).toHaveCount(10);
  await expect(page.locator('[data-ref=draftList]').getByRole('link')).toHaveCount(1);
}
