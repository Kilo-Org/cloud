/* eslint-disable require-await, typescript-eslint/require-await -- the fakes resolve at once, as the native image API does */
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

type FakeImage = {
  width: number;
  height: number;
  release: Mock;
  saveAsync: Mock;
};

type FakeContext = {
  crop: (region: {
    originX: number;
    originY: number;
    width: number;
    height: number;
  }) => FakeContext;
  resize: (size: { width?: number; height?: number }) => FakeContext;
  renderAsync: () => Promise<FakeImage>;
};

const picker = vi.hoisted(() => ({
  requestPermission: vi.fn(),
  launchLibrary: vi.fn(),
}));

const manipulator = vi.hoisted(() => ({
  sources: [] as unknown[],
  options: [] as (Record<string, number> | undefined)[],
  crops: [] as { originX: number; originY: number; width: number; height: number }[],
  resizes: [] as { width?: number; height?: number }[],
  renders: [] as FakeImage[],
}));

function makeImage(width: number, height: number, base64?: string): FakeImage {
  const image: FakeImage = {
    width,
    height,
    release: vi.fn(),
    saveAsync: vi.fn(async () => ({
      uri: 'file:///cache/avatar.jpg',
      width,
      height,
      base64,
    })),
  };
  manipulator.renders.push(image);
  return image;
}

vi.mock('expo-image-picker', () => ({
  requestMediaLibraryPermissionsAsync: picker.requestPermission,
  launchImageLibraryAsync: picker.launchLibrary,
  PermissionStatus: { GRANTED: 'granted' },
}));

vi.mock('expo-image-manipulator', () => ({
  SaveFormat: { JPEG: 'jpeg' },
  ImageManipulator: {
    manipulate: (source: unknown, options?: Record<string, number>) => {
      manipulator.sources.push(source);
      manipulator.options.push(options);
      const context: FakeContext = {
        crop: region => {
          manipulator.crops.push(region);
          return context;
        },
        resize: size => {
          manipulator.resizes.push(size);
          return context;
        },
        renderAsync: async () => {
          const next = manipulator.renders.shift();
          if (!next) {
            throw new Error('no rendered image queued');
          }
          return next;
        },
      };
      return context;
    },
  },
}));

const { pickAvatarImage } = await import('./profile-avatar');

const IMAGE_URI = 'file:///cache/photo.png';
const AVATAR_SIZE = 256;
const MAX_AVATAR_BYTES = 128 * 1024;

function base64WithDecodedLength(decodedLength: number): string {
  const paddingLength = (3 - (decodedLength % 3)) % 3;
  const encodedLength = Math.ceil(decodedLength / 3) * 4;
  return `${'A'.repeat(encodedLength - paddingLength)}${'='.repeat(paddingLength)}`;
}

function allowPermission(): void {
  picker.requestPermission.mockResolvedValue({ granted: true });
}

function pickImage(uri = IMAGE_URI): void {
  picker.launchLibrary.mockResolvedValue({
    canceled: false,
    assets: [{ uri }],
  });
}

beforeEach(() => {
  picker.requestPermission.mockReset();
  picker.launchLibrary.mockReset();
  manipulator.sources.length = 0;
  manipulator.options.length = 0;
  manipulator.crops.length = 0;
  manipulator.resizes.length = 0;
  manipulator.renders.length = 0;
});

describe('pickAvatarImage', () => {
  it('reports denied photo library permission without launching the picker', async () => {
    picker.requestPermission.mockResolvedValue({ granted: false });

    expect(await pickAvatarImage()).toEqual({ status: 'permission-denied' });
    expect(picker.launchLibrary).not.toHaveBeenCalled();
  });

  it('reports cancellation without touching the image', async () => {
    allowPermission();
    picker.launchLibrary.mockResolvedValue({ canceled: true, assets: [] });

    expect(await pickAvatarImage()).toEqual({ status: 'cancelled' });
    expect(manipulator.sources).toEqual([]);
  });

  it('reports a picker launch failure', async () => {
    allowPermission();
    picker.launchLibrary.mockRejectedValue(new Error('picker unavailable'));

    expect(await pickAvatarImage()).toEqual({ status: 'failed', reason: 'picker' });
  });

  it('center-crops a landscape image, encodes it within budget, and releases both refs', async () => {
    allowPermission();
    pickImage();
    const decoded = makeImage(800, 600);
    const cropped = makeImage(AVATAR_SIZE, AVATAR_SIZE, 'AAAA');

    expect(await pickAvatarImage()).toEqual({ status: 'picked', dataBase64: 'AAAA' });
    expect(manipulator.sources).toEqual([IMAGE_URI, decoded]);
    expect(manipulator.options[0]).toEqual({ maxWidth: 1024, maxHeight: 1024 });
    expect(manipulator.crops).toEqual([{ originX: 100, originY: 0, width: 600, height: 600 }]);
    expect(manipulator.resizes).toEqual([{ width: AVATAR_SIZE, height: AVATAR_SIZE }]);
    expect(cropped.saveAsync).toHaveBeenCalledWith({
      format: 'jpeg',
      compress: 0.85,
      base64: true,
    });
    expect(decoded.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });

  it('centers the crop on a portrait image', async () => {
    allowPermission();
    pickImage();
    makeImage(300, 500);
    makeImage(AVATAR_SIZE, AVATAR_SIZE, 'AAAA');

    expect(await pickAvatarImage()).toEqual({ status: 'picked', dataBase64: 'AAAA' });
    expect(manipulator.crops).toEqual([{ originX: 0, originY: 100, width: 300, height: 300 }]);
  });

  it('refuses an image below the minimum dimensions and releases it', async () => {
    allowPermission();
    pickImage();
    const decoded = makeImage(15, 300);

    expect(await pickAvatarImage()).toEqual({ status: 'failed', reason: 'too-small' });
    expect(manipulator.crops).toEqual([]);
    expect(decoded.release).toHaveBeenCalledOnce();
  });

  it('releases the decoded image when the crop render fails', async () => {
    allowPermission();
    pickImage();
    const decoded = makeImage(800, 600);

    expect(await pickAvatarImage()).toEqual({ status: 'failed', reason: 'unreadable' });
    expect(decoded.release).toHaveBeenCalledOnce();
  });

  it('releases both refs when saving fails', async () => {
    allowPermission();
    pickImage();
    const decoded = makeImage(800, 600);
    const cropped = makeImage(AVATAR_SIZE, AVATAR_SIZE);
    cropped.saveAsync.mockRejectedValue(new Error('encode failed'));

    expect(await pickAvatarImage()).toEqual({ status: 'failed', reason: 'unreadable' });
    expect(decoded.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });

  it('accepts an image at the exact byte budget', async () => {
    allowPermission();
    pickImage();
    makeImage(800, 600);
    const atBudget = base64WithDecodedLength(MAX_AVATAR_BYTES);
    makeImage(AVATAR_SIZE, AVATAR_SIZE, atBudget);

    expect(await pickAvatarImage()).toEqual({ status: 'picked', dataBase64: atBudget });
  });

  it('steps JPEG quality down until the image fits', async () => {
    allowPermission();
    pickImage();
    makeImage(800, 600);
    const overBudget = base64WithDecodedLength(MAX_AVATAR_BYTES + 1);
    const cropped = makeImage(AVATAR_SIZE, AVATAR_SIZE);
    cropped.saveAsync
      .mockResolvedValueOnce({
        uri: 'file:///cache/1.jpg',
        width: AVATAR_SIZE,
        height: AVATAR_SIZE,
        base64: overBudget,
      })
      .mockResolvedValueOnce({
        uri: 'file:///cache/2.jpg',
        width: AVATAR_SIZE,
        height: AVATAR_SIZE,
        base64: 'AAAA',
      });

    expect(await pickAvatarImage()).toEqual({ status: 'picked', dataBase64: 'AAAA' });
    expect(cropped.saveAsync).toHaveBeenCalledTimes(2);
    expect(cropped.saveAsync.mock.calls[0]?.[0]).toMatchObject({ compress: 0.85 });
    expect(cropped.saveAsync.mock.calls[1]?.[0]).toMatchObject({ compress: 0.7 });
  });

  it('fails when every quality stays above the avatar budget and releases both refs', async () => {
    allowPermission();
    pickImage();
    const decoded = makeImage(800, 600);
    const cropped = makeImage(AVATAR_SIZE, AVATAR_SIZE);
    const overBudget = base64WithDecodedLength(MAX_AVATAR_BYTES + 1);
    cropped.saveAsync.mockResolvedValue({
      uri: 'file:///cache/over.jpg',
      width: AVATAR_SIZE,
      height: AVATAR_SIZE,
      base64: overBudget,
    });

    expect(await pickAvatarImage()).toEqual({ status: 'failed', reason: 'too-large' });
    expect(cropped.saveAsync).toHaveBeenCalledTimes(5);
    expect(decoded.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });
});
