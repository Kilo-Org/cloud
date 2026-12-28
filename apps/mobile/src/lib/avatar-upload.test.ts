import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AvatarImageError as AvatarImageErrorType } from './avatar-upload';

/** One rendered native image: the shape the encoder reads and releases. */
type FakeImage = {
  width: number;
  height: number;
  release: ReturnType<typeof vi.fn>;
  saveAsync: ReturnType<typeof vi.fn>;
};

type CropRect = { originX: number; originY: number; width: number; height: number };

const manipulator = vi.hoisted(() => ({
  renders: [] as FakeImage[],
  crops: [] as CropRect[],
  resizes: [] as { width?: number; height?: number }[],
  sources: [] as unknown[],
}));

const api = vi.hoisted(() => ({
  fetch: vi.fn(),
  token: vi.fn(),
  origin: vi.fn(),
}));

function makeImage(width: number, height: number, base64: string | undefined): FakeImage {
  return {
    width,
    height,
    release: vi.fn(),
    saveAsync: vi.fn(() =>
      Promise.resolve({
        uri: 'file:///cache/avatar',
        width,
        height,
        base64,
      })
    ),
  };
}

vi.mock('expo-image-manipulator', () => ({
  SaveFormat: { JPEG: 'jpeg', PNG: 'png', WEBP: 'webp' },
  ImageManipulator: {
    manipulate: (source: unknown) => {
      manipulator.sources.push(source);
      const context = {
        crop: (rect: CropRect) => {
          manipulator.crops.push(rect);
          return context;
        },
        resize: (size: { width?: number; height?: number }) => {
          manipulator.resizes.push(size);
          return context;
        },
        renderAsync: () => {
          const next = manipulator.renders.shift();
          if (!next) {
            return Promise.reject(new Error('no rendered image queued'));
          }
          return Promise.resolve(next);
        },
      };
      return context;
    },
  },
}));

vi.mock('expo/fetch', () => ({ fetch: api.fetch }));
vi.mock('@/lib/auth/uts-api', () => ({
  kiloApiAccessToken: api.token,
  kiloApiOrigin: api.origin,
}));

const { AvatarImageError, cropAndEncodeAvatar, fetchProfileSummary } =
  await import('./avatar-upload');

beforeEach(() => {
  manipulator.renders.length = 0;
  manipulator.crops.length = 0;
  manipulator.resizes.length = 0;
  manipulator.sources.length = 0;
  api.fetch.mockReset();
  api.token.mockReset();
  api.origin.mockReset();
});

async function captureError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error: unknown) {
    return error;
  }
  throw new Error('expected the call to reject');
}

describe('cropAndEncodeAvatar', () => {
  it('center-crops a landscape image to a 256 square and releases both native images', async () => {
    const source = makeImage(800, 600, undefined);
    const cropped = makeImage(256, 256, 'BASE64');
    manipulator.renders.push(source, cropped);

    await expect(cropAndEncodeAvatar('file:///photo.jpg')).resolves.toBe('BASE64');

    expect(manipulator.sources).toEqual(['file:///photo.jpg', source]);
    expect(manipulator.crops).toEqual([{ originX: 100, originY: 0, width: 600, height: 600 }]);
    expect(manipulator.resizes).toEqual([{ width: 256, height: 256 }]);
    expect(source.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });

  it('returns raw base64 without a data URI prefix', async () => {
    const source = makeImage(300, 300, undefined);
    const cropped = makeImage(256, 256, 'data:image/webp;base64,AAAA');
    manipulator.renders.push(source, cropped);

    await expect(cropAndEncodeAvatar('file:///photo.jpg')).resolves.toBe('AAAA');
  });

  it('refuses an image under 16 pixels and still releases the native image', async () => {
    const source = makeImage(15, 100, undefined);
    manipulator.renders.push(source);

    const error = await captureError(() => cropAndEncodeAvatar('file:///tiny.png'));

    expect(error).toBeInstanceOf(AvatarImageError);
    expect((error as AvatarImageErrorType).reason).toBe('tooSmall');
    expect(manipulator.crops).toEqual([]);
    expect(source.release).toHaveBeenCalledOnce();
  });

  it('rejects an attempt over the decoded byte budget and tries the next encoding', async () => {
    const source = makeImage(300, 300, undefined);
    const cropped = makeImage(256, 256, undefined);
    cropped.saveAsync
      .mockResolvedValueOnce({ base64: 'A'.repeat(200_000) })
      .mockResolvedValueOnce({ base64: 'AAAA' });
    manipulator.renders.push(source, cropped);

    await expect(cropAndEncodeAvatar('file:///photo.jpg')).resolves.toBe('AAAA');
    expect(cropped.saveAsync).toHaveBeenCalledTimes(2);
    expect(cropped.release).toHaveBeenCalledOnce();
  });

  it('rejects an attempt over the base64 character limit', async () => {
    const source = makeImage(300, 300, undefined);
    const cropped = makeImage(256, 256, undefined);
    cropped.saveAsync
      .mockResolvedValueOnce({ base64: 'A'.repeat(200_001) })
      .mockResolvedValueOnce({ base64: 'BBBB' });
    manipulator.renders.push(source, cropped);

    await expect(cropAndEncodeAvatar('file:///photo.jpg')).resolves.toBe('BBBB');
    expect(cropped.saveAsync).toHaveBeenCalledTimes(2);
  });

  it('fails with tooLarge when every encoding stays over budget', async () => {
    const source = makeImage(300, 300, undefined);
    const cropped = makeImage(256, 256, 'A'.repeat(200_001));
    manipulator.renders.push(source, cropped);

    const error = await captureError(() => cropAndEncodeAvatar('file:///photo.jpg'));

    expect(error).toBeInstanceOf(AvatarImageError);
    expect((error as AvatarImageErrorType).reason).toBe('tooLarge');
    expect(source.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });
});

describe('fetchProfileSummary', () => {
  it('reads the current avatar with the profile read scope', async () => {
    api.token.mockResolvedValue('token-1');
    api.origin.mockReturnValue('https://api.example.test');
    api.fetch.mockResolvedValue(
      Response.json(
        {
          user: {
            image: ' https://cdn.example.test/avatar.png ',
            name: 'Ada Lovelace',
            email: 'ada@example.com',
          },
        },
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    await expect(fetchProfileSummary()).resolves.toEqual({
      avatarUrl: 'https://cdn.example.test/avatar.png',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    });
    expect(api.token).toHaveBeenCalledWith(KILO_API_UTS_SCOPES.profileRead);
    expect(api.fetch).toHaveBeenCalledWith('https://api.example.test/api/profile', {
      credentials: 'omit',
      redirect: 'error',
      headers: { Accept: 'application/json', Authorization: 'Bearer token-1' },
    });
  });

  it('returns a null avatar when the profile has no image', async () => {
    api.token.mockResolvedValue('token-1');
    api.origin.mockReturnValue('https://api.example.test');
    api.fetch.mockResolvedValue(
      Response.json({ user: { image: '', name: '', email: '' } }, { status: 200 })
    );

    await expect(fetchProfileSummary()).resolves.toEqual({
      avatarUrl: null,
      name: '',
      email: '',
    });
  });
});
