// @ts-check
import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import tailwindcss from '@tailwindcss/vite';
import { rehypeHeadingIds } from '@astrojs/markdown-remark';
import rehypeAutolinkHeadings from 'rehype-autolink-headings';
import { headingLinkOptions, shikiThemes } from './src/lib/markdown-options.mjs';
import { transformerCodeTitle } from './src/lib/shiki-code-title.mjs';

export default defineConfig({
  site: 'https://g0rnn.github.io',
  trailingSlash: 'ignore',
  integrations: [mdx(), sitemap({ filter: (page) => new URL(page).pathname !== '/write/' })],
  image: {
    // 레티나 화면에서도 선명하도록 srcset을 만든다.
    layout: 'constrained',
  },
  vite: {
    plugins: [tailwindcss()],
    // 편집기가 나중에 불러오는 모듈까지 개발 서버가 처음부터 준비하게 한다.
    optimizeDeps: { entries: ['src/editor/*.ts'] },
  },
  markdown: {
    shikiConfig: {
      themes: shikiThemes,
      defaultColor: false,
      transformers: [transformerCodeTitle()],
    },
    rehypePlugins: [
      rehypeHeadingIds,
      [rehypeAutolinkHeadings, headingLinkOptions],
    ],
  },
});
