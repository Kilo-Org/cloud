/* eslint-disable require-await -- fake native image methods resolve immediately like the native API */
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';

type SaveOptions = { format: string; compress: number; base64: boolean };
type SavedAvatar = { uri: string; width: number; height: number; base64?: string };

/** One rendered native image: the shape the encoder reads and releases. */
type FakeImage = {
  width: number;
  height: number;
  release: Mock;
  saveAsync: Mock<(options: SaveOptions) => Promise<SavedAvatar>>;
};

const mocks = vi.hoisted(() => ({
  origin: 'https://api.example.com',
  accessToken: vi.fn(async () => 'token'),
  fetch: vi.fn(),
}));

const manipulator = vi.hoisted(() => ({
  renders: [] as FakeImage[],
  manipulateCalls: [] as { source: unknown; options?: unknown }[],
  crops: [] as { originX: number; originY: number; width: number; height: number }[],
  resizes: [] as { width?: number; height?: number }[],
}));

function makeImage(width: number, height: number): FakeImage {
  const image: FakeImage = {
    width,
    height,
    release: vi.fn(),
    saveAsync: vi.fn<(options: SaveOptions) => Promise<SavedAvatar>>(async () => ({
      uri: 'file:///cache/avatar.jpg',
      width,
      height,
      base64: 'AAAA',
    })),
  };
  manipulator.renders.push(image);
  return image;
}

vi.mock('@/lib/auth/uts-api', () => ({
  kiloApiOrigin: () => mocks.origin,
  kiloApiAccessToken: mocks.accessToken,
}));

vi.mock('expo-image-manipulator', () => ({
  SaveFormat: { JPEG: 'jpeg' },
  ImageManipulator: {
    manipulate: (source: unknown, options?: unknown) => {
      manipulator.manipulateCalls.push({ source, options });
      const context = {
        crop: (size: { originX: number; originY: number; width: number; height: number }) => {
          manipulator.crops.push(size);
          return context;
        },
        resize: (size: { width?: number; height?: number }) => {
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

const { AvatarImageError, encodeAvatarImage, fetchProfileAvatar, normalizeAvatarUrl } =
  await import('./profile-avatar');

function profileResponse(body: unknown, ok = true): Response {
  return {
    ok,
    json: async () => body,
  } as unknown as Response;
}

beforeEach(() => {
  manipulator.renders.length = 0;
  manipulator.manipulateCalls.length = 0;
  manipulator.crops.length = 0;
  manipulator.resizes.length = 0;
  mocks.accessToken.mockClear();
  mocks.fetch.mockReset();
  vi.stubGlobal('fetch', mocks.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('normalizeAvatarUrl', () => {
  it('resolves managed root-relative avatar paths against the API origin', () => {
    expect(
      normalizeAvatarUrl('/api/avatars/00000000-0000-4000-8000-000000000001', mocks.origin)
    ).toBe('https://api.example.com/api/avatars/00000000-0000-4000-8000-000000000001');
  });

  it('keeps absolute HTTP avatar URLs and ignores blank values', () => {
    expect(normalizeAvatarUrl('https://cdn.example.com/avatar.png', mocks.origin)).toBe(
      'https://cdn.example.com/avatar.png'
    );
    expect(normalizeAvatarUrl('   ', mocks.origin)).toBeNull();
    expect(normalizeAvatarUrl(undefined, mocks.origin)).toBeNull();
  });
});

describe('fetchProfileAvatar', () => {
  it('reads the profile with the profileRead scope and derives managed avatar details', async () => {
    mocks.fetch.mockResolvedValue(
      profileResponse({
        user: {
          name: 'Ada Lovelace',
          email: 'ada@example.com',
          image: '/api/avatars/00000000-0000-4000-8000-000000000001',
        },
      })
    );

    await expect(fetchProfileAvatar()).resolves.toEqual({
      avatarUrl: 'https://api.example.com/api/avatars/00000000-0000-4000-8000-000000000001',
      initials: 'AL',
    });
    expect(mocks.accessToken).toHaveBeenCalledWith(
      KILO_API_UTS_SCOPES.profileRead,
      expect.any(Number)
    );
    expect(mocks.fetch).toHaveBeenCalledWith('https://api.example.com/api/profile', {
      headers: { Accept: 'application/json', Authorization: 'Bearer token' },
    });
  });

  it('uses the email initial when the profile has no name or photo', async () => {
    mocks.fetch.mockResolvedValue(
      profileResponse({
        user: { name: '', email: 'grace@example.com', image: null },
      })
    );

    await expect(fetchProfileAvatar()).resolves.toEqual({ avatarUrl: null, initials: 'G' });
  });

  it('rejects an unsuccessful profile response', async () => {
    mocks.fetch.mockResolvedValue(profileResponse({}, false));

    await expect(fetchProfileAvatar()).rejects.toThrow();
  });

  it('discards a response that arrives after the auth epoch changed', async () => {
    let resolveFetch: (response: Response) => void = () => {
      throw new Error('Expected fetch to be pending');
    };
    mocks.fetch.mockImplementation(
      () =>
        new Promise<Response>(resolve => {
          resolveFetch = resolve;
        })
    );

    const pending = fetchProfileAvatar();
    await vi.waitFor(() => {
      expect(mocks.fetch).toHaveBeenCalledTimes(1);
    });
    bumpAuthEpoch();
    resolveFetch(
      profileResponse({
        user: { name: 'Old Account', email: 'old@example.com', image: null },
      })
    );

    await expect(pending).rejects.toThrow();
  });
});

describe('encodeAvatarImage', () => {
  it('center-crops to a square, resizes to 256px, strips any data URI prefix, and releases images', async () => {
    const source = makeImage(1000, 600);
    const cropped = makeImage(256, 256);
    cropped.saveAsync.mockResolvedValue({
      uri: 'file:///cache/avatar.jpg',
      width: 256,
      height: 256,
      base64: 'data:image/jpeg;base64,QUJD',
    });

    await expect(encodeAvatarImage('file:///photo.jpg')).resolves.toBe('QUJD');
    expect(manipulator.manipulateCalls[0]).toEqual({
      source: 'file:///photo.jpg',
      options: { maxWidth: 1024, maxHeight: 1024 },
    });
    expect(manipulator.crops).toEqual([{ originX: 200, originY: 0, width: 600, height: 600 }]);
    expect(manipulator.resizes).toEqual([{ width: 256, height: 256 }]);
    expect(cropped.saveAsync).toHaveBeenCalledWith({
      format: 'jpeg',
      compress: 0.85,
      base64: true,
    });
    expect(source.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });

  it('steps down JPEG quality until the encoded image fits the server budget', async () => {
    const source = makeImage(400, 400);
    const cropped = makeImage(256, 256);
    cropped.saveAsync.mockImplementation(async (options: { compress: number }) => ({
      uri: 'file:///cache/avatar.jpg',
      width: 256,
      height: 256,
      base64: options.compress === 0.85 ? 'A'.repeat(180_000) : 'BBBB',
    }));

    await expect(encodeAvatarImage('file:///photo.jpg')).resolves.toBe('BBBB');
    expect(cropped.saveAsync.mock.calls.map(call => call[0].compress)).toEqual([0.85, 0.7]);
    expect(source.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });

  it('refuses an image that stays over budget at every quality', async () => {
    const source = makeImage(400, 400);
    const cropped = makeImage(256, 256);
    cropped.saveAsync.mockResolvedValue({
      uri: 'file:///cache/avatar.jpg',
      width: 256,
      height: 256,
      base64: 'A'.repeat(180_000),
    });

    await expect(encodeAvatarImage('file:///photo.jpg')).rejects.toMatchObject({
      name: 'AvatarImageError',
      reason: 'too-large',
    });
    expect(cropped.saveAsync).toHaveBeenCalledTimes(4);
    expect(source.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });

  it('refuses an image smaller than the minimum dimensions and releases its decoded image', async () => {
    const source = makeImage(15, 20);

    await expect(encodeAvatarImage('file:///tiny.png')).rejects.toBeInstanceOf(AvatarImageError);
    expect(source.release).toHaveBeenCalledOnce();
    expect(manipulator.crops).toEqual([]);
  });
});
