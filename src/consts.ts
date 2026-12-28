export const SITE_TITLE = 'gornn blog';
export const SITE_DESCRIPTION = 'g0rnn의 개발 블로그';
export const GA_ID = 'G-C8J1C26M0C';
export const GITHUB_URL = 'https://github.com/g0rnn';

// 편집기(/write/)의 로그인과 GitHub 전달을 맡는 Cloudflare Worker.
// 로컬 개발에서는 .env.local에 PUBLIC_EDITOR_WORKER_URL을 적어 바꾼다.
export const EDITOR_WORKER_URL: string =
  import.meta.env.PUBLIC_EDITOR_WORKER_URL || 'https://gornn-editor.gyunh01.workers.dev';

export const NAV_LINKS = [
  { href: '/', label: 'posts' },
  { href: '/portfolio/', label: 'portfolio' },
  { href: '/about/', label: 'about' },
  { href: '/rss.xml', label: 'rss' },
];
