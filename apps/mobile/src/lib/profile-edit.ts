import { isSearchableDisplayName } from '@kilocode/uts-contracts';
import * as ImageManipulator from 'expo-image-manipulator';

export const MAX_SELF_SERVE_DISPLAY_NAME_LENGTH = 100;
export const MAX_AVATAR_BYTES = 128 * 1024;
export const MIN_AVATAR_DIMENSION = 16;
export const AVATAR_TARGET_SIZE = 256;

export type DisplayNameError = 'required' | 'tooLong' | 'atSign' | 'invalid';

type DisplayNameValidation =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: DisplayNameError };

/**
 * The same rule `user.updateProfile` applies on the web: trimmed, required,
 * at most 100 characters, no @ marker, searchable, and containing a letter or
 * number. Checked before the round trip so a refusal sits beside its field.
 */
export function validateEditableDisplayName(value: string): DisplayNameValidation {
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, error: 'required' };
  }
  if (trimmed.length > MAX_SELF_SERVE_DISPLAY_NAME_LENGTH) {
    return { ok: false, error: 'tooLong' };
  }
  if (/[@＠]/u.test(trimmed)) {
    return { ok: false, error: 'atSign' };
  }
  if (!isSearchableDisplayName(trimmed) || !/[\p{L}\p{N}]/u.test(trimmed)) {
    return { ok: false, error: 'invalid' };
  }
  return { ok: true, value: trimmed };
}

/**
 * The display name submitted with a profile save: absent while empty, so an
 * untouched field never clears the server's existing display name.
 */
export function submittedDisplayName(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

type AvatarImageErrorCode = 'tooSmall' | 'unreadable' | 'tooLarge';

export class AvatarImageError extends Error {
  readonly code: AvatarImageErrorCode;

  constructor(code: AvatarImageErrorCode, message: string) {
    super(message);
    this.name = 'AvatarImageError';
    this.code = code;
  }
}

function decodedBase64Length(base64: string): number {
  let padding = 0;
  if (base64.endsWith('==')) {
    padding = 2;
  } else if (base64.endsWith('=')) {
    padding = 1;
  }
  return Math.floor((base64.length * 3) / 4) - padding;
}

const AVATAR_ENCODINGS: readonly (readonly [ImageManipulator.SaveFormat, number | undefined])[] = [
  [ImageManipulator.SaveFormat.WEBP, 0.85],
  [ImageManipulator.SaveFormat.WEBP, 0.7],
  [ImageManipulator.SaveFormat.PNG, undefined],
  [ImageManipulator.SaveFormat.JPEG, 0.85],
  [ImageManipulator.SaveFormat.JPEG, 0.7],
];

type AvatarEncoding =
  | { readonly status: 'ok'; readonly base64: string }
  | { readonly status: 'tooLarge' }
  | { readonly status: 'unreadable' };

async function saveAvatar(
  avatar: ImageManipulator.ImageRef,
  format: ImageManipulator.SaveFormat,
  compress: number | undefined
): Promise<ImageManipulator.ImageResult | undefined> {
  try {
    return await avatar.saveAsync({
      format,
      ...(compress === undefined ? {} : { compress }),
      base64: true,
    });
  } catch {
    return undefined;
  }
}

async function encodeWithinBudget(
  avatar: ImageManipulator.ImageRef,
  index: number,
  hadEncoded: boolean
): Promise<AvatarEncoding> {
  if (index >= AVATAR_ENCODINGS.length) {
    return hadEncoded ? { status: 'tooLarge' } : { status: 'unreadable' };
  }
  const encoding = AVATAR_ENCODINGS[index];
  if (!encoding) {
    return hadEncoded ? { status: 'tooLarge' } : { status: 'unreadable' };
  }
  const [format, compress] = encoding;
  const saved = await saveAvatar(avatar, format, compress);
  if (!saved) {
    return encodeWithinBudget(avatar, index + 1, hadEncoded);
  }
  const base64 = saved.base64;
  if (base64 && decodedBase64Length(base64) <= MAX_AVATAR_BYTES) {
    return { status: 'ok', base64 };
  }
  return encodeWithinBudget(avatar, index + 1, true);
}

/**
 * Center-crops the picked image to a square, resizes it to 256×256, and returns
 * the first encoding that fits the 128 KiB avatar budget as raw base64. Native
 * image refs are released however the work ends.
 */
export async function cropAndEncodeAvatar(uri: string): Promise<string> {
  let source: ImageManipulator.ImageRef | undefined = undefined;
  let avatar: ImageManipulator.ImageRef | undefined = undefined;
  try {
    source = await ImageManipulator.ImageManipulator.manipulate(uri).renderAsync();
    if (source.width < MIN_AVATAR_DIMENSION || source.height < MIN_AVATAR_DIMENSION) {
      throw new AvatarImageError(
        'tooSmall',
        `Image must be at least ${MIN_AVATAR_DIMENSION}×${MIN_AVATAR_DIMENSION} pixels.`
      );
    }
    const side = Math.min(source.width, source.height);
    const originX = Math.floor((source.width - side) / 2);
    const originY = Math.floor((source.height - side) / 2);
    avatar = await ImageManipulator.ImageManipulator.manipulate(source)
      .crop({ originX, originY, width: side, height: side })
      .resize({ width: AVATAR_TARGET_SIZE, height: AVATAR_TARGET_SIZE })
      .renderAsync();

    const encoded = await encodeWithinBudget(avatar, 0, false);
    if (encoded.status === 'ok') {
      return encoded.base64;
    }
    if (encoded.status === 'tooLarge') {
      throw new AvatarImageError(
        'tooLarge',
        `Processed image exceeds the ${MAX_AVATAR_BYTES / 1024} KiB limit. Try a simpler photo.`
      );
    }
    throw new AvatarImageError('unreadable', 'Could not process the selected image.');
  } catch (error) {
    if (error instanceof AvatarImageError) {
      throw error;
    }
    throw new AvatarImageError('unreadable', 'Could not process the selected image.');
  } finally {
    avatar?.release();
    source?.release();
  }
}
