import * as ImageManipulator from 'expo-image-manipulator';
import { fetch } from 'expo/fetch';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { z } from 'zod';

import { buildAuthHeaders } from '@/lib/auth/auth-header';
import { kiloApiAccessToken, kiloApiOrigin } from '@/lib/auth/uts-api';

const AVATAR_TARGET_SIZE = 256;
const MIN_AVATAR_DIMENSION = 16;
const MAX_AVATAR_BYTES = 128 * 1024;
const MAX_AVATAR_BASE64_LENGTH = 200_000;

const profileResponseSchema = z.object({
  user: z
    .object({
      image: z.string().nullish(),
      name: z.string().optional(),
      email: z.string().optional(),
    })
    .optional(),
});

type AvatarSaveAttempt = {
  readonly format: ImageManipulator.SaveFormat;
  readonly compress?: number;
};

const AVATAR_SAVE_ATTEMPTS: readonly AvatarSaveAttempt[] = [
  { format: ImageManipulator.SaveFormat.WEBP, compress: 0.85 },
  { format: ImageManipulator.SaveFormat.WEBP, compress: 0.7 },
  { format: ImageManipulator.SaveFormat.PNG },
  { format: ImageManipulator.SaveFormat.JPEG, compress: 0.85 },
  { format: ImageManipulator.SaveFormat.JPEG, compress: 0.7 },
];

/** The profile read query shared by the screen and its development fixture. */
export const PROFILE_AVATAR_QUERY_KEY = ['profile', 'avatar'] as const;

export type ProfileSummary = {
  readonly avatarUrl: string | null;
  readonly name: string;
  readonly email: string;
};

type AvatarImageFailure = 'tooSmall' | 'tooLarge' | 'unreadable';

export class AvatarImageError extends Error {
  readonly reason: AvatarImageFailure;

  constructor(reason: AvatarImageFailure) {
    super(reason);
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

function rawBase64(value: string | undefined): string | null {
  if (value === undefined || value === '') {
    return null;
  }
  if (!value.startsWith('data:')) {
    return value;
  }
  const comma = value.indexOf(',');
  return comma === -1 ? null : value.slice(comma + 1) || null;
}

function withinAvatarBudget(base64: string): boolean {
  return (
    base64.length <= MAX_AVATAR_BASE64_LENGTH && decodedBase64Length(base64) <= MAX_AVATAR_BYTES
  );
}

async function encodeWithinBudget(
  image: ImageManipulator.ImageRef,
  attempts: readonly AvatarSaveAttempt[],
  index: number
): Promise<string | null> {
  const attempt = attempts[index];
  if (attempt === undefined) {
    return null;
  }
  let base64: string | null = null;
  try {
    const saved = await image.saveAsync({
      format: attempt.format,
      base64: true,
      ...(attempt.compress === undefined ? {} : { compress: attempt.compress }),
    });
    base64 = rawBase64(saved.base64);
  } catch {
    base64 = null;
  }
  if (base64 !== null && withinAvatarBudget(base64)) {
    return base64;
  }
  return encodeWithinBudget(image, attempts, index + 1);
}

/**
 * Center-crops a picked image to a 256x256 square and returns raw base64
 * without a data URI prefix. The image must be at least 16x16 pixels and the
 * encoded bytes must fit the 128 KiB / 200,000-character backend budget.
 */
export async function cropAndEncodeAvatar(uri: string): Promise<string> {
  let source: ImageManipulator.ImageRef | undefined = undefined;
  let cropped: ImageManipulator.ImageRef | undefined = undefined;
  try {
    try {
      source = await ImageManipulator.ImageManipulator.manipulate(uri).renderAsync();
    } catch {
      throw new AvatarImageError('unreadable');
    }
    if (source.width < MIN_AVATAR_DIMENSION || source.height < MIN_AVATAR_DIMENSION) {
      throw new AvatarImageError('tooSmall');
    }
    const side = Math.min(source.width, source.height);
    const originX = Math.floor((source.width - side) / 2);
    const originY = Math.floor((source.height - side) / 2);
    try {
      cropped = await ImageManipulator.ImageManipulator.manipulate(source)
        .crop({ originX, originY, width: side, height: side })
        .resize({ width: AVATAR_TARGET_SIZE, height: AVATAR_TARGET_SIZE })
        .renderAsync();
    } catch {
      throw new AvatarImageError('unreadable');
    }

    const base64 = await encodeWithinBudget(cropped, AVATAR_SAVE_ATTEMPTS, 0);
    if (base64 !== null) {
      return base64;
    }
    throw new AvatarImageError('tooLarge');
  } finally {
    cropped?.release();
    source?.release();
  }
}

/**
 * Reads the account's current profile summary, including its avatar URL, with
 * the profile-read UTS scope.
 */
export async function fetchProfileSummary(): Promise<ProfileSummary> {
  const token = await kiloApiAccessToken(KILO_API_UTS_SCOPES.profileRead);
  const origin = kiloApiOrigin();
  const response = await fetch(`${origin}/api/profile`, {
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json', ...buildAuthHeaders(token) },
  });
  if (!response.ok) {
    throw new Error(`profile request failed: ${response.status}`);
  }
  const parsed = profileResponseSchema.safeParse(await response.json());
  const user = parsed.success ? parsed.data.user : undefined;
  const image = user?.image?.trim();
  return {
    avatarUrl: image === undefined || image === '' ? null : image,
    name: user?.name ?? '',
    email: user?.email ?? '',
  };
}
