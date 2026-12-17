/* eslint-disable max-lines, vitest/max-expects, vitest/prefer-called-once -- Covers pixel painting, pre-decode short-circuits, and OffscreenCanvas path behavior; each scenario asserts several independent call counts and the installed linter also mandates CalledTimes. */
import { describe, expect, it, vi } from 'vitest';
import {
  MASK_FAILED_ERROR,
  blackOutBoxes,
  maskScreenshotDataUrl,
} from './browser-screenshot-masking';
import type { PixelImage } from './browser-screenshot-masking';

const UNTOUCHED_RED = 0x11;
const UNTOUCHED_GREEN = 0x22;
const UNTOUCHED_BLUE = 0x33;
const UNTOUCHED_ALPHA = 0x44;

const createImage = (width: number, height: number): PixelImage => {
  const data = new Uint8ClampedArray(width * height * 4);

  for (let index = 0; index < data.length; index += 4) {
    data[index] = UNTOUCHED_RED;
    data[index + 1] = UNTOUCHED_GREEN;
    data[index + 2] = UNTOUCHED_BLUE;
    data[index + 3] = UNTOUCHED_ALPHA;
  }

  return { data, height, width };
};

const pixelAt = (
  image: PixelImage,
  column: number,
  row: number
): { alpha: number; blue: number; green: number; red: number } => {
  const index = (row * image.width + column) * 4;

  return {
    alpha: image.data[index + 3] ?? -1,
    blue: image.data[index + 2] ?? -1,
    green: image.data[index + 1] ?? -1,
    red: image.data[index] ?? -1,
  };
};

const BLACK = { alpha: 255, blue: 0, green: 0, red: 0 };
const UNTOUCHED = {
  alpha: UNTOUCHED_ALPHA,
  blue: UNTOUCHED_BLUE,
  green: UNTOUCHED_GREEN,
  red: UNTOUCHED_RED,
};

type Pixel = readonly [column: number, row: number];

const expectPixels = (
  image: PixelImage,
  pixels: readonly Pixel[],
  expected: { alpha: number; blue: number; green: number; red: number }
): void => {
  for (const [column, row] of pixels) {
    expect(pixelAt(image, column, row)).toStrictEqual(expected);
  }
};

describe('opaque box painting', () => {
  it('blacks out exactly the covered pixels and leaves their neighbours untouched', () => {
    const image = createImage(4, 4);

    blackOutBoxes(image, [{ height: 2, left: 1, top: 1, width: 2 }], 1);

    expect(pixelAt(image, 1, 1)).toStrictEqual(BLACK);
    expectPixels(
      image,
      [
        [1, 1],
        [2, 1],
        [1, 2],
        [2, 2],
      ],
      BLACK
    );
    expectPixels(
      image,
      [
        [0, 0],
        [0, 1],
        [1, 0],
        [3, 1],
        [1, 3],
        [3, 3],
      ],
      UNTOUCHED
    );
  });

  it('doubles the covered region at scale 2', () => {
    const image = createImage(4, 4);

    blackOutBoxes(image, [{ height: 1, left: 1, top: 1, width: 1 }], 1);
    expect(pixelAt(image, 1, 1)).toStrictEqual(BLACK);
    expect(pixelAt(image, 2, 2)).toStrictEqual(UNTOUCHED);

    const scaledImage = createImage(4, 4);

    blackOutBoxes(scaledImage, [{ height: 1, left: 1, top: 1, width: 1 }], 2);

    expectPixels(
      scaledImage,
      [
        [2, 2],
        [3, 2],
        [2, 3],
        [3, 3],
      ],
      BLACK
    );
    expectPixels(
      scaledImage,
      [
        [1, 1],
        [1, 2],
        [0, 0],
      ],
      UNTOUCHED
    );
  });

  it('clamps a box that starts outside the image', () => {
    const image = createImage(4, 4);

    blackOutBoxes(image, [{ height: 3, left: -2, top: -2, width: 3 }], 1);

    expect(pixelAt(image, 0, 0)).toStrictEqual(BLACK);
    expect(pixelAt(image, 1, 0)).toStrictEqual(UNTOUCHED);
    expect(pixelAt(image, 0, 1)).toStrictEqual(UNTOUCHED);
    expect(pixelAt(image, 1, 1)).toStrictEqual(UNTOUCHED);
  });

  it('clamps a box that overflows the image and never writes past the buffer', () => {
    const image = createImage(4, 4);
    const byteLength = image.data.length;

    blackOutBoxes(image, [{ height: 10, left: 2, top: 2, width: 10 }], 1);

    expectPixels(
      image,
      [
        [2, 2],
        [3, 2],
        [2, 3],
        [3, 3],
      ],
      BLACK
    );
    expect(pixelAt(image, 1, 1)).toStrictEqual(UNTOUCHED);
    expect(image.data).toHaveLength(byteLength);
  });

  it('ignores a zero-area box', () => {
    const image = createImage(3, 3);

    blackOutBoxes(
      image,
      [
        { height: 0, left: 1, top: 1, width: 0 },
        { height: 2, left: 0, top: 0, width: 0 },
      ],
      1
    );

    const everyPixel = [0, 1, 2].flatMap(column => [0, 1, 2].map((row): Pixel => [column, row]));

    expect(pixelAt(image, 1, 1)).toStrictEqual(UNTOUCHED);
    expectPixels(image, everyPixel, UNTOUCHED);
  });

  it('ignores a zero-area box at fractional .5 coordinates', () => {
    const image = createImage(3, 3);

    blackOutBoxes(
      image,
      [
        { height: 0, left: 1.5, top: 1.5, width: 0 },
        { height: 2, left: 1.5, top: 0, width: 0 },
        { height: 0, left: 0, top: 1.5, width: 2 },
      ],
      1
    );

    expect(pixelAt(image, 1, 1)).toStrictEqual(UNTOUCHED);
    expect(pixelAt(image, 1, 2)).toStrictEqual(UNTOUCHED);
    expect(pixelAt(image, 2, 1)).toStrictEqual(UNTOUCHED);
  });

  it('blacks out the union of overlapping boxes', () => {
    const image = createImage(4, 4);

    blackOutBoxes(
      image,
      [
        { height: 2, left: 0, top: 0, width: 2 },
        { height: 2, left: 1, top: 1, width: 2 },
      ],
      1
    );

    expect(pixelAt(image, 1, 1)).toStrictEqual(BLACK);
    expectPixels(
      image,
      [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
        [2, 1],
        [1, 2],
        [2, 2],
      ],
      BLACK
    );
    expectPixels(
      image,
      [
        [2, 0],
        [0, 2],
        [3, 3],
      ],
      UNTOUCHED
    );
  });
});

const DATA_URL = 'data:image/png;base64,AAAA';

describe('masked screenshot data URLs', () => {
  it('returns the input data URL without decoding when there are no boxes', async () => {
    const decode = vi.fn(() => Promise.reject(new Error('decode must not run')));

    const result = await maskScreenshotDataUrl(
      { boxes: [], dataUrl: DATA_URL, mediaType: 'image/png', scale: 2 },
      { decode }
    );

    expect(result).toStrictEqual({ dataUrl: DATA_URL, ok: true });
    expect(decode).toHaveBeenCalledTimes(0);
  });

  it('reports a decode failure without returning a data URL', async () => {
    const result = await maskScreenshotDataUrl(
      {
        boxes: [{ height: 10, left: 0, top: 0, width: 10 }],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale: 1,
      },
      {
        decode: () => Promise.reject(new Error('broken image')),
      }
    );

    expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(result).not.toHaveProperty('dataUrl');
  });

  it('reports an encode failure without returning a data URL', async () => {
    const result = await maskScreenshotDataUrl(
      {
        boxes: [{ height: 1, left: 0, top: 0, width: 1 }],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale: 1,
      },
      {
        decode: () => Promise.resolve(createImage(2, 2)),
        encodePng: () => Promise.reject(new Error('cannot encode')),
      }
    );

    expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(result).not.toHaveProperty('dataUrl');
  });

  it('returns the input data URL without decoding when every box cannot intersect a positive image area', async () => {
    const decode = vi.fn(() => Promise.reject(new Error('decode must not run')));
    const encodePng = vi.fn(() => Promise.reject(new Error('encode must not run')));
    const cases = [
      {
        boxes: [{ height: 5, left: -10, top: 0, width: 2 }],
        scale: 1,
      },
      {
        boxes: [{ height: 5, left: 0, top: -10, width: 5 }],
        scale: 1,
      },
      {
        boxes: [{ height: 0, left: 1.5, top: 1.5, width: 0 }],
        scale: 1,
      },
      {
        boxes: [{ height: 5, left: 0, top: 0, width: -1 }],
        scale: 1,
      },
      {
        boxes: [{ height: 5, left: Number.NaN, top: 0, width: 5 }],
        scale: 1,
      },
      {
        boxes: [{ height: 5, left: 0, top: 0, width: Number.POSITIVE_INFINITY }],
        scale: 1,
      },
      {
        boxes: [{ height: 5, left: 0, top: 0, width: 5 }],
        scale: 0,
      },
      {
        boxes: [{ height: 5, left: 0, top: 0, width: 5 }],
        scale: Number.NaN,
      },
    ];

    const results = await Promise.all(
      cases.map(({ boxes, scale }) =>
        maskScreenshotDataUrl(
          { boxes, dataUrl: DATA_URL, mediaType: 'image/png', scale },
          { decode, encodePng }
        )
      )
    );

    expect(results).toStrictEqual(cases.map(() => ({ dataUrl: DATA_URL, ok: true })));
    expect(decode).toHaveBeenCalledTimes(0);
    expect(encodePng).toHaveBeenCalledTimes(0);
  });

  it('skips encoding when decoded boxes paint no pixel of the image', async () => {
    const decode = vi.fn(() => Promise.resolve(createImage(4, 4)));
    const encodePng = vi.fn(() => Promise.reject(new Error('encode must not run')));

    const result = await maskScreenshotDataUrl(
      {
        boxes: [{ height: 2, left: 10, top: 0, width: 2 }],
        dataUrl: DATA_URL,
        mediaType: 'image/jpeg',
        scale: 1,
      },
      { decode, encodePng }
    );

    expect(result).toStrictEqual({ dataUrl: DATA_URL, ok: true });
    expect(decode).toHaveBeenCalledTimes(1);
    expect(encodePng).toHaveBeenCalledTimes(0);
  });

  it('round trips through injected decode and encode with the outside pixel intact', async () => {
    const image = createImage(4, 4);
    let encoded: PixelImage | null = null;

    const result = await maskScreenshotDataUrl(
      {
        boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
        dataUrl: DATA_URL,
        mediaType: 'image/jpeg',
        scale: 1,
      },
      {
        decode: () => Promise.resolve(image),
        encodePng: (masked: PixelImage) => {
          encoded = masked;

          return Promise.resolve('data:image/png;base64,bWFza2Vk');
        },
      }
    );

    expect(result).toStrictEqual({ dataUrl: 'data:image/png;base64,bWFza2Vk', ok: true });
    expect(encoded).toBe(image);
    expect(pixelAt(image, 1, 1)).toStrictEqual(BLACK);
    expect(pixelAt(image, 0, 0)).toStrictEqual(UNTOUCHED);
  });
});

interface CanvasContextMock {
  drawImage: ReturnType<typeof vi.fn>;
  fillRect: ReturnType<typeof vi.fn>;
  fillStyle: string;
}

const stubCanvasImage = (width: number, height: number, drawError?: Error) => {
  const close = vi.fn();
  const fillRect = vi.fn();
  const convertToBlob = vi.fn(() =>
    Promise.resolve(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }))
  );
  const context: CanvasContextMock = {
    drawImage: vi.fn(() => {
      if (drawError !== undefined) {
        throw drawError;
      }
    }),
    fillRect,
    fillStyle: '',
  };
  const createOffscreenCanvas = vi.fn(
    class FakeOffscreenCanvas {
      convertToBlob = convertToBlob;
      getContext = vi.fn(() => context);
    }
  );
  const fetchMock = vi.fn(() =>
    Promise.resolve({ blob: () => Promise.resolve(new Blob(['image'])) })
  );
  const createImageBitmapMock = vi.fn(() => Promise.resolve({ close, height, width }));

  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('createImageBitmap', createImageBitmapMock);
  vi.stubGlobal('OffscreenCanvas', createOffscreenCanvas);

  return {
    close,
    context,
    convertToBlob,
    createImageBitmapMock,
    createOffscreenCanvas,
    fillRect,
    unstub: () => {
      vi.unstubAllGlobals();
    },
  };
};

describe('canvas screenshot masking', () => {
  it('skips canvas construction, drawing, and encoding when no box intersects the image', async () => {
    const canvas = stubCanvasImage(10, 10);

    try {
      const result = await maskScreenshotDataUrl({
        boxes: [
          { height: 4, left: 20, top: 2, width: 4 },
          { height: 4, left: 2, top: -10, width: 4 },
          { height: 4, left: 0, top: 10, width: 4 },
          { height: 0, left: 1.5, top: 1.5, width: 0 },
          { height: 4, left: Number.NaN, top: 0, width: 4 },
        ],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale: 1,
      });

      expect(result).toStrictEqual({ dataUrl: DATA_URL, ok: true });
      expect(
        [
          canvas.createOffscreenCanvas,
          canvas.context.drawImage,
          canvas.fillRect,
          canvas.convertToBlob,
        ].map(call => call.mock.calls.length)
      ).toStrictEqual([0, 0, 0, 0]);
      expect(canvas.close).toHaveBeenCalledTimes(1);
    } finally {
      canvas.unstub();
    }
  });

  it('paints a sub-pixel box edge that touches the image', async () => {
    const canvas = stubCanvasImage(10, 10);

    try {
      const result = await maskScreenshotDataUrl({
        boxes: [{ height: 1, left: 9.7, top: 2, width: 0.1 }],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale: 1,
      });

      expect(result.ok).toBe(true);
      expect(result).not.toStrictEqual({ dataUrl: DATA_URL, ok: true });
      expect(canvas.createOffscreenCanvas).toHaveBeenCalledTimes(1);
      expect(canvas.context.drawImage).toHaveBeenCalledTimes(1);
      expect(canvas.fillRect).toHaveBeenCalledWith(9, 2, 1, 1);
      expect(canvas.convertToBlob).toHaveBeenCalledWith({ type: 'image/png' });
      expect(canvas.close).toHaveBeenCalledTimes(1);
    } finally {
      canvas.unstub();
    }
  });

  it('paints only the boxes that intersect the image, clamped to its bounds', async () => {
    const canvas = stubCanvasImage(10, 10);

    try {
      const result = await maskScreenshotDataUrl({
        boxes: [
          { height: 2, left: 20, top: 0, width: 2 },
          { height: 5, left: 8, top: 8, width: 5 },
          { height: 0, left: 1.5, top: 1.5, width: 0 },
        ],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale: 1,
      });

      expect(result.ok).toBe(true);
      expect(canvas.createOffscreenCanvas).toHaveBeenCalledTimes(1);
      expect(canvas.fillRect).toHaveBeenCalledExactlyOnceWith(8, 8, 2, 2);
      expect(canvas.convertToBlob).toHaveBeenCalledTimes(1);
      expect(canvas.close).toHaveBeenCalledTimes(1);
    } finally {
      canvas.unstub();
    }
  });

  it('closes the bitmap and fails closed when drawing throws', async () => {
    const canvas = stubCanvasImage(10, 10, new Error('draw failed'));

    try {
      const result = await maskScreenshotDataUrl({
        boxes: [{ height: 5, left: 1, top: 1, width: 5 }],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale: 1,
      });

      expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
      expect(canvas.close).toHaveBeenCalledTimes(1);
      expect(canvas.convertToBlob).toHaveBeenCalledTimes(0);
    } finally {
      canvas.unstub();
    }
  });
});
