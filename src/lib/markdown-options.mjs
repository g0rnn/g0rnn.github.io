// 사이트 빌드(astro.config.mjs)와 편집기 미리보기가 함께 쓰는 마크다운 설정.
/** @type {{ light: 'github-light', dark: 'github-dark' }} */
export const shikiThemes = { light: 'github-light', dark: 'github-dark' };

/** @type {import('rehype-autolink-headings').Options} */
export const headingLinkOptions = {
  behavior: 'append',
  test: ['h2', 'h3', 'h4', 'h5', 'h6'],
  properties: { className: ['heading-link'], ariaLabel: 'Link to this section' },
  content: {
    type: 'element',
    tagName: 'span',
    properties: { className: ['heading-link-icon'] },
    children: [{ type: 'text', value: '#' }],
  },
};
