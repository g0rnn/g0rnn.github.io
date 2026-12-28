import type { Element, Root } from 'hast';
import type { HighlighterCore } from 'shiki/core';
import { shikiThemes } from '../lib/markdown-options.mjs';
import { transformerCodeTitle } from '../lib/shiki-code-title.mjs';

// 사이트 빌드(Astro)가 만드는 코드 블록과 같은 모양을 만든다. 언어 문법은 글에 나온 것만 불러온다.

let highlighter: Promise<HighlighterCore> | undefined;
const languageLoads = new Map<string, Promise<boolean>>();
const cache = new Map<string, Element>();

function getHighlighter(): Promise<HighlighterCore> {
  if (highlighter) return highlighter;
  const created = (async () => {
    const [{ createHighlighterCore }, { createOnigurumaEngine }, { bundledThemes }] = await Promise.all([
      import('shiki/core'),
      import('shiki/engine/oniguruma'),
      import('shiki/themes'),
    ]);
    return createHighlighterCore({
      themes: Object.values(shikiThemes).map((name) => bundledThemes[name]),
      langs: [],
      // 빌드와 같은 정규식 엔진이라야 색이 똑같이 나온다.
      engine: createOnigurumaEngine(import('shiki/wasm')),
    });
  })();
  highlighter = created;
  created.catch(() => (highlighter = undefined)); // 네트워크가 끊겼으면 다음에 다시 받는다.
  return created;
}

function loadLanguage(core: HighlighterCore, lang: string): Promise<boolean> {
  const loading = languageLoads.get(lang);
  if (loading) return loading;
  const load = (async () => {
    const { bundledLanguages } = await import('shiki/langs');
    if (!Object.hasOwn(bundledLanguages, lang)) return false;
    await core.loadLanguage(bundledLanguages[lang as keyof typeof bundledLanguages]);
    return true;
  })();
  languageLoads.set(lang, load);
  load.catch(() => languageLoads.delete(lang));
  return load;
}

const PLAIN = new Set(['plaintext', 'text', 'txt', 'plain', 'ansi']);

export async function highlightCode(code: string, lang: string, meta: string | undefined): Promise<Element> {
  const key = JSON.stringify([lang, meta, code]);
  const cached = cache.get(key);
  if (cached) return structuredClone(cached);

  const core = await getHighlighter();
  const known = PLAIN.has(lang) || (await loadLanguage(core, lang));
  const usedLang = known ? lang : 'plaintext';
  const root = core.codeToHast(code.replace(/(?:\r\n|\r|\n)$/, ''), {
    lang: usedLang,
    themes: shikiThemes,
    defaultColor: false,
    meta: meta ? { __raw: meta } : undefined,
    transformers: [
      {
        pre(node) {
          node.properties.class = String(node.properties.class ?? '').replace(/shiki/g, 'astro-code');
          node.properties.style = `${node.properties.style ?? ''}; overflow-x: auto;`;
          node.properties.dataLanguage = usedLang;
        },
      },
      transformerCodeTitle(),
    ],
  }) as Root;
  const result = root.children[0] as Element;
  if (cache.size > 300) cache.clear();
  cache.set(key, result);
  return structuredClone(result);
}
