// 이미지 이름과 파일 형식을 다루는 순수 함수. 화면에서 줄이는 일은 image-process.ts가 맡는다.

export type ImageKind = 'png' | 'jpeg' | 'gif' | 'svg' | 'webp' | 'avif' | 'heic' | 'bmp' | 'unknown';

export const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  avif: 'image/avif',
};

export const isImageFile = (name: string): boolean => extensionOf(name) in MIME;
export const extensionOf = (name: string): string => /\.([^./]+)$/.exec(name)?.[1].toLowerCase() ?? '';
export const mimeOf = (name: string): string => MIME[extensionOf(name)] ?? 'application/octet-stream';

/** 확장자나 브라우저가 알려 준 형식 대신 파일 앞부분을 보고 판단한다. */
export function detectKind(bytes: Uint8Array): ImageKind {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (ascii(0, 4) === 'GIF8') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(0, 2) === 'BM') return 'bmp';
  if (ascii(4, 8) === 'ftyp') {
    const brands = ascii(8, 40);
    if (/avif|avis/.test(brands)) return 'avif';
    if (/hei[cfmsx]|hev[cmsx]|mif1|msf1/.test(brands)) return 'heic';
  }
  if (/^\s*(?:<\?xml|<!--|<!DOCTYPE svg|<svg)/i.test(new TextDecoder().decode(bytes.subarray(0, 512)).replace(/^\uFEFF/, ''))) {
    return /<svg[\s>]/i.test(new TextDecoder().decode(bytes)) ? 'svg' : 'unknown';
  }
  return 'unknown';
}

/** image-1.png, image-2.webp처럼 번호가 겹치지 않는 이름을 고른다. */
export function nextImageName(existing: Iterable<string>, extension: string): string {
  const used = new Set<number>();
  for (const name of existing) {
    const number = /^image-(\d+)\.[^.]+$/i.exec(name)?.[1];
    if (number) used.add(Number(number));
  }
  let next = 1;
  while (used.has(next)) next += 1;
  return `image-${next}.${extension}`;
}

export function fitWithin(width: number, height: number, max: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= max) return { width, height };
  const scale = max / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

interface PngChunk {
  type: string;
  start: number;
  end: number;
}

function pngChunks(bytes: Uint8Array): PngChunk[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: PngChunk[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const end = offset + 12 + view.getUint32(offset);
    if (end > bytes.length) throw new Error('PNG 파일이 손상되었습니다.');
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    chunks.push({ type, start: offset, end });
    offset = end;
    if (type === 'IEND') return chunks; // IEND 뒤에 덧붙은 데이터도 버린다.
  }
  throw new Error('PNG 파일이 손상되었습니다.');
}

// 그림을 그리는 데 필요한 조각만 남긴다. EXIF, 글자 정보, 찍은 시각과 모르는 조각은 버린다.
const PNG_KEEP = new Set(
  'IHDR PLTE IDAT IEND tRNS gAMA cHRM sRGB iCCP cICP mDCV cLLI sBIT bKGD pHYs acTL fcTL fdAT'.split(' '),
);

export interface PngInfo {
  width: number;
  height: number;
  animated: boolean;
  hasExif: boolean;
}

export function pngInfo(bytes: Uint8Array): PngInfo {
  const types = pngChunks(bytes).map((chunk) => chunk.type);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    width: view.getUint32(16),
    height: view.getUint32(20),
    animated: types.includes('acTL'),
    hasExif: types.includes('eXIf'),
  };
}

export function stripPngMetadata(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const kept = [bytes.subarray(0, 8)];
  for (const chunk of pngChunks(bytes)) if (PNG_KEEP.has(chunk.type)) kept.push(bytes.subarray(chunk.start, chunk.end));
  const result = new Uint8Array(kept.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of kept) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/** VP8X 머리말의 애니메이션 표시를 본다. */
export function isAnimatedWebp(bytes: Uint8Array): boolean {
  return String.fromCharCode(...bytes.subarray(12, 16)) === 'VP8X' && (bytes[20] & 0x02) !== 0;
}
