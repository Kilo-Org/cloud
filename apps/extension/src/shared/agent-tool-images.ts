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

export const TOOL_IMAGE_CHANGE_JOURNAL_MAX_ENTRIES = 64;
export const TOOL_IMAGE_CHANGE_JOURNAL_TTL_MS = 60_000;

const toolImages = new Map<string, string>();
let toolImagesRevision = 0;

interface ToolImageChangeRecord {
  readonly partIds: readonly string[];
  readonly sequence: number;
  readonly timestamp: number;
}

const toolImageChanges: ToolImageChangeRecord[] = [];
let toolImageChangeSequence = 0;
const EMPTY_CHANGED_PART_IDS: ReadonlySet<string> = new Set();

const pruneToolImageChanges = (now: number): void => {
  while (toolImageChanges.length > 0) {
    const [oldest] = toolImageChanges;
    if (oldest === undefined || now - oldest.timestamp < TOOL_IMAGE_CHANGE_JOURNAL_TTL_MS) {
      break;
    }
    toolImageChanges.shift();
  }
};

const recordToolImageChanges = (partIds: readonly string[], now: number): void => {
  if (partIds.length === 0) {
    return;
  }
  pruneToolImageChanges(now);
  toolImageChangeSequence += 1;
  toolImageChanges.push({
    partIds: partIds.length === 1 ? partIds : [...new Set(partIds)],
    sequence: toolImageChangeSequence,
    timestamp: now,
  });
  while (toolImageChanges.length > TOOL_IMAGE_CHANGE_JOURNAL_MAX_ENTRIES) {
    toolImageChanges.shift();
  }
};

export interface ToolImageChanges {
  readonly changedPartIds: ReadonlySet<string>;
  readonly cursor: number;
  readonly stale: boolean;
}

export const getToolImagesRevision = (): number => toolImagesRevision;

/** Current journal position; pass it to `getToolImageChangesSince` later. */
export const getToolImagesCursor = (): number => {
  pruneToolImageChanges(Date.now());
  return toolImageChangeSequence;
};

export const getToolImageChangesSince = (cursor: number): ToolImageChanges => {
  pruneToolImageChanges(Date.now());
  const currentCursor = toolImageChangeSequence;
  if (cursor === currentCursor) {
    return { changedPartIds: EMPTY_CHANGED_PART_IDS, cursor: currentCursor, stale: false };
  }

  const [oldest] = toolImageChanges;
  if (
    !Number.isInteger(cursor) ||
    cursor < 0 ||
    cursor > currentCursor ||
    oldest === undefined ||
    cursor < oldest.sequence - 1
  ) {
    return { changedPartIds: EMPTY_CHANGED_PART_IDS, cursor: currentCursor, stale: true };
  }

  const changedPartIds = new Set<string>();
  for (const record of toolImageChanges) {
    if (record.sequence > cursor) {
      for (const partId of record.partIds) {
        changedPartIds.add(partId);
      }
    }
  }
  return { changedPartIds, cursor: currentCursor, stale: false };
};

const IMAGE_DATA_URL_PREFIX = 'data:image/';

const isImageDataUrl = (dataUrl: string): boolean => {
  if (!dataUrl.startsWith(IMAGE_DATA_URL_PREFIX)) {
    return false;
  }
  const headerEnd = dataUrl.indexOf(',');
  if (headerEnd === -1 || headerEnd >= dataUrl.length - 1) {
    return false;
  }
  const semicolonIndex = dataUrl.indexOf(';', IMAGE_DATA_URL_PREFIX.length);
  const subtypeEnd =
    semicolonIndex === -1 || semicolonIndex > headerEnd ? headerEnd : semicolonIndex;
  return subtypeEnd > IMAGE_DATA_URL_PREFIX.length;
};

export const rememberToolImage = (
  partId: string,
  attachment: { mime: string; filename?: string; dataUrl: string }
): void => {
  if (!attachment.mime.startsWith('image/')) {
    return;
  }
  if (!isImageDataUrl(attachment.dataUrl)) {
    return;
  }
  const previousDataUrl = toolImages.get(partId);
  toolImages.delete(partId);
  toolImages.set(partId, attachment.dataUrl);
  const changedPartIds: string[] = [];
  if (previousDataUrl !== attachment.dataUrl) {
    changedPartIds.push(partId);
  }
  while (toolImages.size > MAX_TOOL_IMAGES) {
    const [oldest] = toolImages.keys();
    if (oldest === undefined) {
      break;
    }
    toolImages.delete(oldest);
    changedPartIds.push(oldest);
  }
  toolImagesRevision += 1;
  recordToolImageChanges(changedPartIds, Date.now());
};

export const getToolImage = (partId: string): string | undefined => toolImages.get(partId);

/** Clears remembered images and bumps the revision so cached renders refresh. */
export const clearToolImages = (): void => {
  const changedPartIds = [...toolImages.keys()];
  toolImages.clear();
  toolImagesRevision += 1;
  recordToolImageChanges(changedPartIds, Date.now());
};
