/**
 * Blacks out unreadable regions of a page screenshot before the image leaves
 * the extension, so an agent caller never receives pixels of a cross-origin
 * iframe whose content it may not read.
 *
 * Masking runs on an `OffscreenCanvas`, which exists in the background service
 * worker; the module never touches `document`.
 */

/** A region to mask, in CSS pixels in document coordinates. */
export interface ScreenshotBox {
  height: number;
  left: number;
  top: number;
  width: number;
}

/** Message returned when a screenshot cannot be masked and must not be sent. */
export const MASK_FAILED_ERROR = 'The screenshot could not be masked for this caller.';

/** What a masker caller supplies: the captured image plus the regions to hide. */
export interface ScreenshotMaskInput {
  boxes: readonly ScreenshotBox[];
  dataUrl: string;
  /**
   * The captured image's media type. The masked result is always PNG because a
   * lossy re-encode would smear the mask edges.
   */
  mediaType: string;
  /** Device pixel ratio the capture was taken at, so CSS boxes map to pixels. */
  scale: number;
}

/** A masked data URL, or the reason no data URL may be returned. */
export type ScreenshotMaskResult = { dataUrl: string; ok: true } | { error: string; ok: false };

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const PREFIX_CODES = Uint8Array.from(
  PNG_DATA_URL_PREFIX,
  character => character.codePointAt(0) ?? 0
);
const PAD_CODE = '='.codePointAt(0) ?? 0;
const base64Code = (index: number): number => BASE64_ALPHABET.codePointAt(index) ?? 0;

const encodePngBytesAsDataUrl = (bytes: Uint8Array): string => {
  const encodedLength = Math.ceil(bytes.length / 3) * 4;
  const output = new Uint8Array(PREFIX_CODES.length + encodedLength);
  output.set(PREFIX_CODES);
  let cursor = PREFIX_CODES.length;

  for (let offset = 0; offset < bytes.length; offset += 3) {
    const remaining = bytes.length - offset;
    const first = bytes[offset] ?? 0;
    const second = bytes[offset + 1] ?? 0;
    const third = bytes[offset + 2] ?? 0;

    output[cursor++] = base64Code(first >> 2);
    output[cursor++] = base64Code(((first & 3) << 4) | (second >> 4));
    output[cursor++] = remaining > 1 ? base64Code(((second & 15) << 2) | (third >> 6)) : PAD_CODE;
    output[cursor++] = remaining > 2 ? base64Code(third & 63) : PAD_CODE;
  }

  return new TextDecoder('ascii').decode(output);
};

const readBlobAsPngDataUrl = (blob: Blob): Promise<string> =>
  // oxlint-disable-next-line promise/avoid-new -- FileReader reports completion only through events.
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener(
      'load',
      () => {
        const { result } = reader;
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- FileReader reports string | ArrayBuffer | null at the DOM boundary.
        if (typeof result !== 'string' || !result.startsWith(PNG_DATA_URL_PREFIX)) {
          reject(new Error('FileReader returned an invalid PNG data URL.'));
          return;
        }

        resolve(result);
      },
      { once: true }
    );
    reader.addEventListener(
      'error',
      () => {
        reject(reader.error ?? new Error('FileReader failed.'));
      },
      { once: true }
    );
    reader.addEventListener(
      'abort',
      () => {
        reject(new Error('FileReader aborted.'));
      },
      { once: true }
    );
    reader.readAsDataURL(blob);
  });

const encodePngBlobAsDataUrl = async (blob: Blob): Promise<string> => {
  const pngBlob = blob.type === 'image/png' ? blob : blob.slice(0, blob.size, 'image/png');

  if (pngBlob.size === 0) {
    return PNG_DATA_URL_PREFIX;
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Node test runtimes expose no FileReader global.
  if (typeof FileReader === 'function') {
    return readBlobAsPngDataUrl(pngBlob);
  }

  return encodePngBytesAsDataUrl(new Uint8Array(await pngBlob.arrayBuffer()));
};

const paintMaskBox = (
  context: OffscreenCanvasRenderingContext2D,
  box: ScreenshotBox,
  scale: number
): void => {
  if (!(box.width > 0) || !(box.height > 0)) {
    return;
  }

  const left = box.left * scale;
  const top = box.top * scale;
  const right = (box.left + box.width) * scale;
  const bottom = (box.top + box.height) * scale;

  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(right) ||
    !Number.isFinite(bottom)
  ) {
    return;
  }

  const startX = Math.floor(left);
  const startY = Math.floor(top);

  context.fillRect(startX, startY, Math.ceil(right) - startX, Math.ceil(bottom) - startY);
};

/**
 * Decodes the screenshot into an `ImageBitmap`, draws it on an
 * `OffscreenCanvas`, and paints every box with opaque black rects. Each rect
 * is snapped outwards to whole pixels, so a pixel a box touches is painted,
 * never skipped.
 */
const maskScreenshotPngWithCanvas = async (input: ScreenshotMaskInput): Promise<string> => {
  if (!Number.isFinite(input.scale) || input.scale <= 0) {
    throw new Error('Cannot mask a screenshot without a positive finite scale.');
  }

  const response = await fetch(input.dataUrl);
  const bitmap = await createImageBitmap(await response.blob());

  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');

    if (context === null) {
      throw new Error('OffscreenCanvas has no 2d context.');
    }

    context.drawImage(bitmap, 0, 0);
    context.fillStyle = '#000';

    for (const box of input.boxes) {
      paintMaskBox(context, box, input.scale);
    }

    const masked = await canvas.convertToBlob({ type: 'image/png' });

    return await encodePngBlobAsDataUrl(masked);
  } finally {
    bitmap.close();
  }
};

/**
 * Returns the screenshot with every box blacked out, always as a PNG data URL,
 * or the failure message when the image cannot be decoded or re-encoded. With
 * no boxes the input data URL is returned as is and nothing is decoded, so a
 * caller that may read everything pays no image work.
 */
export const maskScreenshotDataUrl = async (
  input: ScreenshotMaskInput
): Promise<ScreenshotMaskResult> => {
  if (input.boxes.length === 0) {
    return { dataUrl: input.dataUrl, ok: true };
  }

  try {
    return { dataUrl: await maskScreenshotPngWithCanvas(input), ok: true };
  } catch {
    return { error: MASK_FAILED_ERROR, ok: false };
  }
};
