import {
  detectKind,
  fitWithin,
  isAnimatedWebp,
  mimeOf,
  pngInfo,
  stripPngMetadata,
} from './image-files.ts';

const MAX_SIDE = 2400;
const MAX_ORIGINAL_BYTES = 20 * 1024 * 1024;

export interface ProcessedImage {
  blob: Blob;
  extension: string;
}

export class ImageProblem extends Error {}

async function decode(file: Blob): Promise<ImageBitmap> {
  return createImageBitmap(file, { imageOrientation: 'from-image' });
}

/** 캔버스에 다시 그리므로 위치 정보 같은 메타데이터는 남지 않는다. */
async function redraw(bitmap: ImageBitmap, type: string, quality?: number): Promise<Blob> {
  const { width, height } = fitWithin(bitmap.width, bitmap.height, MAX_SIDE);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new ImageProblem('이미지를 처리하지 못했습니다.');
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  if (!blob) throw new ImageProblem('이미지를 처리하지 못했습니다.');
  return blob;
}

export async function processImage(file: Blob): Promise<ProcessedImage> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = detectKind(bytes);

  if (kind === 'unknown') throw new ImageProblem('이미지 파일이 아니거나 지원하지 않는 형식입니다.');
  if (kind === 'gif' || kind === 'svg') {
    if (bytes.length > MAX_ORIGINAL_BYTES) throw new ImageProblem('20MB보다 큰 GIF와 SVG는 넣을 수 없습니다.');
    return { blob: new Blob([bytes], { type: mimeOf(`.${kind}`) }), extension: kind };
  }
  if (kind === 'webp' && isAnimatedWebp(bytes)) {
    throw new ImageProblem('움직이는 WebP는 넣을 수 없습니다. GIF로 바꿔서 넣어 주세요.');
  }

  if (kind === 'png') {
    let info;
    try {
      info = pngInfo(bytes);
    } catch {
      throw new ImageProblem('PNG 파일이 손상되어 열 수 없습니다.');
    }
    // 회전 정보가 든 PNG는 정보만 지우면 방향이 틀어질 수 있어 다시 그린다.
    const canKeepPixels = info.animated || (Math.max(info.width, info.height) <= MAX_SIDE && !info.hasExif);
    if (canKeepPixels) return { blob: new Blob([stripPngMetadata(bytes)], { type: 'image/png' }), extension: 'png' };
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await decode(file);
  } catch {
    throw new ImageProblem(
      kind === 'heic'
        ? '이 브라우저는 HEIC 사진을 열 수 없습니다. JPEG나 PNG로 바꿔서 넣어 주세요.'
        : '이미지가 손상되어 열 수 없습니다.',
    );
  }
  try {
    if (kind === 'png') return { blob: await redraw(bitmap, 'image/png'), extension: 'png' };
    const webp = await redraw(bitmap, 'image/webp', 0.85);
    if (webp.type === 'image/webp') return { blob: webp, extension: 'webp' };
    // Safari는 WebP로 저장하지 못하고 PNG를 준다. 사진은 JPEG가 훨씬 작다.
    return { blob: await redraw(bitmap, 'image/jpeg', 0.85), extension: 'jpg' };
  } finally {
    bitmap.close();
  }
}
