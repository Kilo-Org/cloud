import * as ImageManipulator from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';

const AVATAR_TARGET_SIZE = 256;
const MAX_AVATAR_BYTES = 128 * 1024;
const MAX_AVATAR_BASE64_LENGTH = 200_000;
const MIN_AVATAR_DIMENSION = 16;
const MAX_AVATAR_DIMENSION = 1024;
const JPEG_QUALITIES = [0.85, 0.7, 0.5, 0.35, 0.2] as const;

export type AvatarPickFailureReason = 'picker' | 'unreadable' | 'too-small' | 'too-large';

type AvatarEncodeFailureReason = Exclude<AvatarPickFailureReason, 'picker'>;

type AvatarPickResult =
  | { readonly status: 'picked'; readonly dataBase64: string }
  | { readonly status: 'cancelled' }
  | { readonly status: 'permission-denied' }
  | { readonly status: 'failed'; readonly reason: AvatarPickFailureReason };

class AvatarEncodeFailure extends Error {
  readonly reason: AvatarEncodeFailureReason;

  constructor(reason: AvatarEncodeFailureReason) {
    super(reason);
    this.name = 'AvatarEncodeFailure';
    this.reason = reason;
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

async function saveAvatarWithinBudget(
  cropped: ImageManipulator.ImageRef,
  remainingQualities: readonly number[]
): Promise<string> {
  const [compress, ...rest] = remainingQualities;
  if (compress === undefined) {
    throw new AvatarEncodeFailure('too-large');
  }
  const saved = await cropped.saveAsync({
    format: ImageManipulator.SaveFormat.JPEG,
    compress,
    base64: true,
  });
  const dataBase64 = saved.base64;
  if (dataBase64 === undefined || dataBase64 === '') {
    throw new AvatarEncodeFailure('unreadable');
  }
  if (
    dataBase64.length <= MAX_AVATAR_BASE64_LENGTH &&
    decodedBase64Length(dataBase64) <= MAX_AVATAR_BYTES
  ) {
    return dataBase64;
  }
  return saveAvatarWithinBudget(cropped, rest);
}

/**
 * Decodes the picked image with a bounded longest edge. The decoder is asked
 * for the bound, but a loader that ignores it would hand back a full-resolution
 * image, so the rendered size is enforced again and the intermediate released.
 */
async function renderBoundedAvatar(uri: string): Promise<ImageManipulator.ImageRef> {
  const loaded = await ImageManipulator.ImageManipulator.manipulate(uri, {
    maxWidth: MAX_AVATAR_DIMENSION,
    maxHeight: MAX_AVATAR_DIMENSION,
  }).renderAsync();
  const scale = Math.min(1, MAX_AVATAR_DIMENSION / Math.max(loaded.width, loaded.height));
  if (scale >= 1) {
    return loaded;
  }
  try {
    return await ImageManipulator.ImageManipulator.manipulate(loaded)
      .resize({
        width: Math.round(loaded.width * scale),
        height: Math.round(loaded.height * scale),
      })
      .renderAsync();
  } finally {
    loaded.release();
  }
}

/**
 * Center-crops the picked image to a 256×256 square and encodes it as JPEG
 * within the server's 128 KiB avatar budget, stepping quality down until it
 * fits. The source dimensions are checked before any downscale, so a valid
 * extreme-aspect photo is not refused for its scaled-down narrow edge. Every
 * intermediate native image is released in a finally block.
 */
async function encodeAvatar(uri: string, width: number, height: number): Promise<string> {
  const hasSourceDimensions =
    Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
  if (hasSourceDimensions && (width < MIN_AVATAR_DIMENSION || height < MIN_AVATAR_DIMENSION)) {
    throw new AvatarEncodeFailure('too-small');
  }
  let decoded: ImageManipulator.ImageRef | undefined = undefined;
  try {
    decoded = await renderBoundedAvatar(uri);
    if (
      !hasSourceDimensions &&
      (decoded.width < MIN_AVATAR_DIMENSION || decoded.height < MIN_AVATAR_DIMENSION)
    ) {
      throw new AvatarEncodeFailure('too-small');
    }
    const side = Math.min(decoded.width, decoded.height);
    const originX = Math.floor((decoded.width - side) / 2);
    const originY = Math.floor((decoded.height - side) / 2);
    let cropped: ImageManipulator.ImageRef | undefined = undefined;
    try {
      cropped = await ImageManipulator.ImageManipulator.manipulate(decoded)
        .crop({ originX, originY, width: side, height: side })
        .resize({ width: AVATAR_TARGET_SIZE, height: AVATAR_TARGET_SIZE })
        .renderAsync();
      return await saveAvatarWithinBudget(cropped, JPEG_QUALITIES);
    } finally {
      cropped?.release();
    }
  } finally {
    decoded?.release();
  }
}

/**
 * Picks one image from the photo library and returns the encoded avatar bytes
 * for `user.uploadAvatar`. Cancellation and permission refusal are outcomes,
 * not failures; picking or encoding trouble maps to a failure reason the screen
 * can explain.
 */
export async function pickAvatarImage(): Promise<AvatarPickResult> {
  let asset: { readonly uri: string; readonly width: number; readonly height: number } | undefined =
    undefined;
  try {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      return { status: 'permission-denied' };
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: false,
      allowsMultipleSelection: false,
      quality: 1,
    });
    if (!result.canceled) {
      const picked = result.assets[0];
      if (picked !== undefined) {
        asset = { uri: picked.uri, width: picked.width, height: picked.height };
      }
    }
  } catch {
    return { status: 'failed', reason: 'picker' };
  }
  if (asset === undefined) {
    return { status: 'cancelled' };
  }
  try {
    return {
      status: 'picked',
      dataBase64: await encodeAvatar(asset.uri, asset.width, asset.height),
    };
  } catch (error) {
    if (error instanceof AvatarEncodeFailure) {
      return { status: 'failed', reason: error.reason };
    }
    return { status: 'failed', reason: 'unreadable' };
  }
}
