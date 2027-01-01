/*
 * Newest tool images kept in memory, per panel load. A screenshot data URL is
 * often megabytes, and the side panel is long-lived, so this cannot grow
 * without a bound. Past the cap the oldest entry is evicted and that tool
 * panel falls back to rendering its text output — the image does not come
 * back, because the bytes were stripped before storage and are not refetched.
 * ponytail: fixed count cap; switch to a byte budget if large images start
 * evicting useful ones early.
 */
export const MAX_TOOL_IMAGES = 50;
export const MAX_TOOL_IMAGE_CHANGES = 512;
export const TOOL_IMAGE_CHANGE_TTL_MS = 60_000;

const toolImages = new Map<string, string>();
let toolImagesRevision = 0;

interface ToolImageChange {
  expiresAt: number;
  partId: string;
  revision: number;
}

const toolImageChanges: ToolImageChange[] = [];
let toolImageChangeFloor = 0;

const sweepExpiredToolImageChanges = (now: number): void => {
  let expiredCount = 0;
  while (expiredCount < toolImageChanges.length) {
    const change = toolImageChanges[expiredCount];
    if (change === undefined || change.expiresAt > now) {
      break;
    }
    toolImageChangeFloor = Math.max(toolImageChangeFloor, change.revision);
    expiredCount += 1;
  }
  if (expiredCount > 0) {
    toolImageChanges.splice(0, expiredCount);
  }
};

const recordToolImageChange = (partId: string, revision: number, now: number): void => {
  sweepExpiredToolImageChanges(now);
  toolImageChanges.push({ expiresAt: now + TOOL_IMAGE_CHANGE_TTL_MS, partId, revision });
  while (toolImageChanges.length > MAX_TOOL_IMAGE_CHANGES) {
    const oldest = toolImageChanges.shift();
    if (oldest === undefined) {
      break;
    }
    toolImageChangeFloor = Math.max(toolImageChangeFloor, oldest.revision);
  }
};

export const getToolImagesRevision = (): number => toolImagesRevision;

/**
 * True when no retained change after `asOfRevision` touched a dependent part
 * and the change log still covers the revision range since `asOfRevision`.
 * Entries older than a dropped change must rebuild instead of trusting a
 * partial history.
 */
export const areToolImagesCurrent = (
  asOfRevision: number,
  hasDependentPart: (partId: string) => boolean
): boolean => {
  const now = Date.now();
  sweepExpiredToolImageChanges(now);
  if (asOfRevision < toolImageChangeFloor) {
    return false;
  }
  for (let index = toolImageChanges.length - 1; index >= 0; index -= 1) {
    const change = toolImageChanges[index];
    if (change === undefined || change.revision <= asOfRevision) {
      break;
    }
    if (hasDependentPart(change.partId)) {
      return false;
    }
  }
  return true;
};

export const rememberToolImage = (
  partId: string,
  attachment: { mime: string; filename?: string; dataUrl: string }
): void => {
  if (!attachment.mime.startsWith('image/')) {
    return;
  }
  if (!attachment.dataUrl.startsWith('data:image/')) {
    return;
  }
  toolImages.delete(partId);
  toolImages.set(partId, attachment.dataUrl);
  const evictedPartIds: string[] = [];
  while (toolImages.size > MAX_TOOL_IMAGES) {
    const [oldest] = toolImages.keys();
    if (oldest === undefined) {
      break;
    }
    toolImages.delete(oldest);
    evictedPartIds.push(oldest);
  }
  toolImagesRevision += 1;
  const now = Date.now();
  recordToolImageChange(partId, toolImagesRevision, now);
  for (const evictedPartId of evictedPartIds) {
    recordToolImageChange(evictedPartId, toolImagesRevision, now);
  }
};

export const getToolImage = (partId: string): string | undefined => toolImages.get(partId);

/** Clears remembered images and tracks every affected part so caches refresh. */
export const clearToolImages = (): void => {
  const clearedPartIds = [...toolImages.keys()];
  toolImages.clear();
  toolImagesRevision += 1;
  const now = Date.now();
  for (const partId of clearedPartIds) {
    recordToolImageChange(partId, toolImagesRevision, now);
  }
};
