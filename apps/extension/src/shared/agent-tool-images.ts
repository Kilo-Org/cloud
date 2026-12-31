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

const toolImages = new Map<string, string>();
const changeListeners = new Set<(partIds: readonly string[]) => void>();

export type ToolImageChangeListener = (partIds: readonly string[]) => void;

/**
 * Subscribe to the exact part IDs whose image changed. Cached renders use this
 * to invalidate only the aggregates that depend on an affected part.
 */
export const subscribeToolImageChanges = (listener: ToolImageChangeListener): (() => void) => {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
};

const notifyToolImageChanges = (partIds: readonly string[]): void => {
  if (partIds.length === 0) {
    return;
  }
  for (const listener of changeListeners) {
    listener(partIds);
  }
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
  const affectedPartIds = [partId];
  while (toolImages.size > MAX_TOOL_IMAGES) {
    const [oldest] = toolImages.keys();
    if (oldest === undefined) {
      break;
    }
    toolImages.delete(oldest);
    affectedPartIds.push(oldest);
  }
  notifyToolImageChanges(affectedPartIds);
};

export const getToolImage = (partId: string): string | undefined => toolImages.get(partId);

/** Clears remembered images and notifies caches about every removed part. */
export const clearToolImages = (): void => {
  const affectedPartIds = [...toolImages.keys()];
  toolImages.clear();
  notifyToolImageChanges(affectedPartIds);
};
