// 기존 Docusaurus 태그 주소(/tags/spring-security)를 그대로 유지한다.
export function tagSlug(tag: string): string {
  return tag.trim().toLowerCase().replace(/\s+/g, '-');
}
