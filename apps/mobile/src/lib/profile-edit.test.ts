/* eslint-disable require-await, typescript-eslint/require-await -- the fakes resolve at once, as the native image API does */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type FakeRef = {
  width: number;
  height: number;
  release: ReturnType<typeof vi.fn>;
  saveAsync: ReturnType<typeof vi.fn>;
};

type ManipulateCall = {
  source: unknown;
  crop?: unknown;
  resize?: unknown;
};

const native = vi.hoisted(() => ({
  calls: [] as ManipulateCall[],
  decoded: [] as FakeRef[],
  cropped: [] as FakeRef[],
}));

function makeRef(width: number, height: number): FakeRef {
  return {
    width,
    height,
    release: vi.fn(),
    saveAsync: vi.fn(async () => ({ base64: 'AAAA' })),
  };
}

vi.mock('expo-image-manipulator', () => {
  const SaveFormat = { WEBP: 'webp', PNG: 'png', JPEG: 'jpeg' };
  const ImageManipulator = {
    manipulate: (source: unknown) => {
      const call: ManipulateCall = { source };
      native.calls.push(call);
      const context = {
        crop: (rect: unknown) => {
          call.crop = rect;
          return context;
        },
        resize: (size: unknown) => {
          call.resize = size;
          return context;
        },
        renderAsync: async () => {
          const next = typeof source === 'string' ? native.decoded.shift() : native.cropped.shift();
          if (!next) {
            throw new Error('no rendered image queued');
          }
          return next;
        },
      };
      return context;
    },
  };
  return { SaveFormat, ImageManipulator };
});

const {
  AVATAR_TARGET_SIZE,
  AvatarImageError,
  MAX_AVATAR_BYTES,
  MIN_AVATAR_DIMENSION,
  cropAndEncodeAvatar,
  submittedDisplayName,
  validateEditableDisplayName,
} = await import('./profile-edit');

beforeEach(() => {
  native.calls.length = 0;
  native.decoded.length = 0;
  native.cropped.length = 0;
});

describe('validateEditableDisplayName', () => {
  it('trims and accepts a searchable display name with letters or numbers', () => {
    expect(validateEditableDisplayName('  Ada Lovelace  ')).toEqual({
      ok: true,
      value: 'Ada Lovelace',
    });
    expect(validateEditableDisplayName('李四 2')).toEqual({ ok: true, value: '李四 2' });
  });

  it.each(['', '   '])('requires a non-empty name for %j', value => {
    expect(validateEditableDisplayName(value)).toEqual({ ok: false, error: 'required' });
  });

  it('rejects names longer than the maximum length', () => {
    expect(validateEditableDisplayName('a'.repeat(101))).toEqual({
      ok: false,
      error: 'tooLong',
    });
  });

  it.each(['ada @handle', 'ada ＠handle'])('rejects the @ marker', value => {
    expect(validateEditableDisplayName(value)).toEqual({ ok: false, error: 'atSign' });
  });

  it.each(['!!!', 'Ada\u0000Lovelace', 'undefined undefined'])(
    'rejects invalid names such as %s',
    value => {
      expect(validateEditableDisplayName(value)).toEqual({ ok: false, error: 'invalid' });
    }
  );
});

describe('submittedDisplayName', () => {
  it('omits an empty or whitespace-only field', () => {
    expect(submittedDisplayName('')).toBeUndefined();
    expect(submittedDisplayName('   ')).toBeUndefined();
  });

  it('returns the trimmed display name when anything was typed', () => {
    expect(submittedDisplayName('  Ada  ')).toBe('Ada');
  });
});

describe('cropAndEncodeAvatar', () => {
  it('center-crops to a square, resizes to 256, encodes WebP, and releases both refs', async () => {
    const decoded = makeRef(800, 600);
    const cropped = makeRef(AVATAR_TARGET_SIZE, AVATAR_TARGET_SIZE);
    native.decoded.push(decoded);
    native.cropped.push(cropped);

    await expect(cropAndEncodeAvatar('file:///photo.jpg')).resolves.toBe('AAAA');

    expect(native.calls[0]).toEqual({ source: 'file:///photo.jpg' });
    expect(native.calls[1]).toMatchObject({
      source: decoded,
      crop: { originX: 100, originY: 0, width: 600, height: 600 },
      resize: { width: AVATAR_TARGET_SIZE, height: AVATAR_TARGET_SIZE },
    });
    expect(cropped.saveAsync).toHaveBeenCalledWith({
      format: 'webp',
      compress: 0.85,
      base64: true,
    });
    expect(decoded.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });

  it('falls through to a smaller encoding when the earlier results exceed the budget', async () => {
    const huge = 'A'.repeat(200_000);
    const decoded = makeRef(100, 100);
    const cropped = makeRef(AVATAR_TARGET_SIZE, AVATAR_TARGET_SIZE);
    cropped.saveAsync
      .mockResolvedValueOnce({ base64: huge })
      .mockResolvedValueOnce({ base64: huge })
      .mockResolvedValueOnce({ base64: 'BBBB' });
    native.decoded.push(decoded);
    native.cropped.push(cropped);

    await expect(cropAndEncodeAvatar('file:///photo.png')).resolves.toBe('BBBB');
    expect(cropped.saveAsync).toHaveBeenCalledTimes(3);
    expect(cropped.saveAsync.mock.calls[2]?.[0]).toEqual({ format: 'png', base64: true });
    expect(decoded.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });

  it('rejects an image smaller than the minimum dimension and releases it', async () => {
    const decoded = makeRef(MIN_AVATAR_DIMENSION - 1, 100);
    native.decoded.push(decoded);

    const thrown = await cropAndEncodeAvatar('file:///tiny.png').catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(AvatarImageError);
    expect((thrown as InstanceType<typeof AvatarImageError>).code).toBe('tooSmall');
    expect(decoded.release).toHaveBeenCalledOnce();
  });

  it('rejects images whose encodings all exceed the 128 KiB budget', async () => {
    const decoded = makeRef(100, 100);
    const cropped = makeRef(AVATAR_TARGET_SIZE, AVATAR_TARGET_SIZE);
    cropped.saveAsync.mockResolvedValue({ base64: 'A'.repeat(200_000) });
    native.decoded.push(decoded);
    native.cropped.push(cropped);

    const thrown = await cropAndEncodeAvatar('file:///photo.jpg').catch((error: unknown) => error);

    expect(MAX_AVATAR_BYTES).toBe(128 * 1024);
    expect(thrown).toBeInstanceOf(AvatarImageError);
    expect((thrown as InstanceType<typeof AvatarImageError>).code).toBe('tooLarge');
    expect(decoded.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });

  it('rejects an image that cannot be read or encoded and releases its ref', async () => {
    const decoded = makeRef(100, 100);
    const cropped = makeRef(AVATAR_TARGET_SIZE, AVATAR_TARGET_SIZE);
    cropped.saveAsync.mockRejectedValue(new Error('encoder failed'));
    native.decoded.push(decoded);
    native.cropped.push(cropped);

    const thrown = await cropAndEncodeAvatar('file:///photo.jpg').catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(AvatarImageError);
    expect((thrown as InstanceType<typeof AvatarImageError>).code).toBe('unreadable');
    expect(decoded.release).toHaveBeenCalledOnce();
    expect(cropped.release).toHaveBeenCalledOnce();
  });
});
