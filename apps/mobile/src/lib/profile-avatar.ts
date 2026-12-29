import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import * as ImageManipulator from 'expo-image-manipulator';
import { z } from 'zod';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { buildAuthHeaders } from '@/lib/auth/auth-header';
import { kiloApiAccessToken, kiloApiOrigin } from '@/lib/auth/uts-api';

export const PROFILE_AVATAR_QUERY_KEY = ['profile', 'avatar'] as const;

export type ProfileAvatar = {
  readonly avatarUrl: string | null;
  readonly initials: string;
};

const MAX_AVATAR_BYTES = 128 * 1024;
const MAX_AVATAR_BASE64_LENGTH = 200_000;
const MIN_AVATAR_DIMENSION = 16;
const MAX_AVATAR_DIMENSION = 1024;
const AVATAR_TARGET_SIZE = 256;
const AVATAR_QUALITY_STEPS = [0.85, 0.7, 0.55, 0.4] as const;

const profileResponseSchema = z.object({
  user: z.object({
    name: z.string().nullish(),
    email: z.string().nullish(),
    image: z.string().nullish(),
  }),
});

function profileAvatarFetchError(reason: string): Error {
  const error = new Error(reason);
  error.name = 'ProfileAvatarFetchError';
  return error;
}

export class AvatarImageError extends Error {
  readonly reason: 'unreadable' | 'too-small' | 'too-large';

  constructor(reason: 'unreadable' | 'too-small' | 'too-large') {
    super(reason);
    this.name = 'AvatarImageError';
    this.reason = reason;
  }
}

function profileInitials(
  name: string | null | undefined,
  email: string | null | undefined
): string {
  const trimmedName = name?.trim() ?? '';
  const trimmedEmail = email?.trim() ?? '';
  const source = trimmedName !== '' ? trimmedName : trimmedEmail;
  if (source === '') {
    return '';
  }
  return source
    .split(/\s+/)
    .map(part => part.charAt(0).toLocaleUpperCase())
    .join('')
    .slice(0, 2);
}

/** Resolves a profile-provided avatar URL for rendering; root-relative managed paths use the API origin. */
export function normalizeAvatarUrl(
  raw: string | null | undefined,
  origin: string = kiloApiOrigin()
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return `${origin.replace(/\/$/, '')}${trimmed}`;
  }
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

/** Reads the signed-in account's current profile photo and fallback initials. */
export async function fetchProfileAvatar(epoch = currentAuthEpoch()): Promise<ProfileAvatar> {
  const origin = kiloApiOrigin();
  const token = await kiloApiAccessToken(KILO_API_UTS_SCOPES.profileRead, epoch);
  if (!isCurrentAuthEpoch(epoch)) {
    throw profileAvatarFetchError('stale');
  }
  const response = await fetch(`${origin}/api/profile`, {
    headers: { Accept: 'application/json', ...buildAuthHeaders(token) },
  });
  if (!isCurrentAuthEpoch(epoch)) {
    throw profileAvatarFetchError('stale');
  }
  if (!response.ok) {
    throw profileAvatarFetchError('unavailable');
  }
  const payload: unknown = await response.json();
  if (!isCurrentAuthEpoch(epoch)) {
    throw profileAvatarFetchError('stale');
  }
  const parsed = profileResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw profileAvatarFetchError('invalid');
  }
  const { name, email, image } = parsed.data.user;
  return {
    avatarUrl: normalizeAvatarUrl(image, origin),
    initials: profileInitials(name, email),
  };
}

function stripDataUriPrefix(base64: string): string {
  if (!base64.startsWith('data:')) {
    return base64;
  }
  const comma = base64.indexOf(',');
  return comma === -1 ? '' : base64.slice(comma + 1);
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

function fitsAvatarBudget(base64: string): boolean {
  return (
    base64.length > 0 &&
    base64.length <= MAX_AVATAR_BASE64_LENGTH &&
    decodedBase64Length(base64) <= MAX_AVATAR_BYTES
  );
}

/**
 * Center-crops a picked image to a 256x256 square and encodes raw base64 JPEG bytes within the
 * server's avatar size limits. Both native image refs are released however encoding ends.
 */
async function encodeAvatarAtQuality(
  cropped: ImageManipulator.ImageRef,
  qualityIndex: number
): Promise<string> {
  const quality = AVATAR_QUALITY_STEPS[qualityIndex];
  if (quality === undefined) {
    throw new AvatarImageError('too-large');
  }
  const saved = await cropped.saveAsync({
    format: ImageManipulator.SaveFormat.JPEG,
    compress: quality,
    base64: true,
  });
  if (saved.base64 === undefined || saved.base64 === '') {
    throw new AvatarImageError('unreadable');
  }
  const raw = stripDataUriPrefix(saved.base64);
  if (fitsAvatarBudget(raw)) {
    return raw;
  }
  return encodeAvatarAtQuality(cropped, qualityIndex + 1);
}

export async function encodeAvatarImage(uri: string): Promise<string> {
  let source: ImageManipulator.ImageRef | undefined = undefined;
  let cropped: ImageManipulator.ImageRef | undefined = undefined;
  try {
    source = await ImageManipulator.ImageManipulator.manipulate(uri, {
      maxWidth: MAX_AVATAR_DIMENSION,
      maxHeight: MAX_AVATAR_DIMENSION,
    }).renderAsync();
    const { width, height } = source;
    if (width < MIN_AVATAR_DIMENSION || height < MIN_AVATAR_DIMENSION) {
      throw new AvatarImageError('too-small');
    }
    const side = Math.min(width, height);
    const originX = Math.floor((width - side) / 2);
    const originY = Math.floor((height - side) / 2);
    cropped = await ImageManipulator.ImageManipulator.manipulate(source)
      .crop({ originX, originY, width: side, height: side })
      .resize({ width: AVATAR_TARGET_SIZE, height: AVATAR_TARGET_SIZE })
      .renderAsync();
    return await encodeAvatarAtQuality(cropped, 0);
  } catch (error) {
    if (error instanceof AvatarImageError) {
      throw error;
    }
    throw new AvatarImageError('unreadable');
  } finally {
    cropped?.release();
    source?.release();
  }
}
