import * as spec from '@/lib/user/avatar-constraints';

export const AVATAR_TARGET_SIZE = 256;
export const MAX_INPUT_AVATAR_FILE_BYTES = 10 * 1024 * 1024;
const ACCEPTED_AVATAR_MIME_TYPES: ReadonlySet<string> = new Set(spec.ALLOWED_AVATAR_CONTENT_TYPES);
const MAX_KIB = spec.MAX_AVATAR_BYTES / 1024;
const MIN_DIM = spec.MIN_AVATAR_DIMENSION;

function decodedBase64Length(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

function extractBase64ForMime(dataUrl: string, expectedMime: string): string | null {
  const prefix = `data:${expectedMime};base64,`;
  if (!dataUrl.startsWith(prefix)) return null;
  const base64 = dataUrl.slice(prefix.length);
  return base64.length > 0 ? base64 : null;
}

type LoadedSource = {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
};

async function loadImageSource(file: File): Promise<LoadedSource> {
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      throw new Error('Could not decode the selected image.');
    }
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => bitmap.close(),
    };
  }

  const objectUrl = URL.createObjectURL(file);
  return await new Promise<LoadedSource>((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      resolve({
        source: image,
        width: image.naturalWidth,
        height: image.naturalHeight,
        cleanup: () => URL.revokeObjectURL(objectUrl),
      });
    };
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Could not decode the selected image.'));
    };
    image.src = objectUrl;
  });
}

/**
 * Center-crops an image file to a 256×256 square on an offscreen canvas and encodes it
 * as WebP (falling back to PNG, then JPEG if needed) within the 128 KiB avatar budget.
 * Returns raw base64 without a data URI prefix.
 */
export async function cropAndEncodeAvatar(file: File): Promise<string> {
  if (!ACCEPTED_AVATAR_MIME_TYPES.has(file.type)) {
    throw new Error('Choose a PNG, JPEG, or WebP image.');
  }
  if (file.size === 0) {
    throw new Error('The selected image file is empty.');
  }
  if (file.size > MAX_INPUT_AVATAR_FILE_BYTES) {
    throw new Error('Image file must be 10 MB or smaller.');
  }

  const loaded = await loadImageSource(file);
  try {
    if (loaded.width < MIN_DIM || loaded.height < MIN_DIM) {
      throw new Error(`Image must be at least ${MIN_DIM}×${MIN_DIM} pixels.`);
    }

    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_TARGET_SIZE;
    canvas.height = AVATAR_TARGET_SIZE;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Unable to process image in this browser.');
    }

    const side = Math.min(loaded.width, loaded.height);
    const sx = Math.floor((loaded.width - side) / 2);
    const sy = Math.floor((loaded.height - side) / 2);

    context.clearRect(0, 0, AVATAR_TARGET_SIZE, AVATAR_TARGET_SIZE);
    context.drawImage(
      loaded.source,
      sx,
      sy,
      side,
      side,
      0,
      0,
      AVATAR_TARGET_SIZE,
      AVATAR_TARGET_SIZE
    );

    const attempts: ReadonlyArray<readonly [string, number | undefined]> = [
      ['image/webp', 0.85],
      ['image/webp', 0.7],
      ['image/png', undefined],
      ['image/jpeg', 0.85],
      ['image/jpeg', 0.7],
    ];

    for (const [mime, quality] of attempts) {
      const dataUrl =
        quality === undefined ? canvas.toDataURL(mime) : canvas.toDataURL(mime, quality);
      const base64 = extractBase64ForMime(dataUrl, mime);
      if (base64 && decodedBase64Length(base64) <= spec.MAX_AVATAR_BYTES) {
        return base64;
      }
    }

    throw new Error(`Processed image exceeds the ${MAX_KIB} KiB limit. Try a simpler photo.`);
  } finally {
    loaded.cleanup();
  }
}
