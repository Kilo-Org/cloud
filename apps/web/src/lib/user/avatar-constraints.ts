export const ALLOWED_AVATAR_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type AllowedAvatarContentType = (typeof ALLOWED_AVATAR_CONTENT_TYPES)[number];
export const MAX_AVATAR_BYTES = 128 * 1024;
export const MIN_AVATAR_DIMENSION = 16;
