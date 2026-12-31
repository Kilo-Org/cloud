import { type FilePart, shouldEmitToolAttachment, type ToolPart } from '@kilocode/cloud-agent-sdk';

export const IMAGE_PREVIEW_MAX_ASPECT_RATIO = 3;
export const IMAGE_PREVIEW_MIN_ASPECT_RATIO = 0.75;
export const IMAGE_PREVIEW_FALLBACK_ASPECT_RATIO = 4 / 3;

/** The fields that distinguish two attachments on the same tool part. */
export type ToolAttachmentIdentity = Readonly<{ mime: string; filename?: string }>;

/**
 * Canonical cache identity for one attachment on a tool part. The writer,
 * readers, and pending checks all derive their key through this function so
 * distinct attachments on one part never share a cache slot or lookup.
 */
export function getToolAttachmentCacheKey(
  partId: string,
  { mime, filename }: ToolAttachmentIdentity
): string {
  if (!filename) {
    return JSON.stringify([partId, mime, null]);
  }
  return JSON.stringify([partId, mime, filename]);
}

/**
 * Image attachments on a completed tool part.
 *
 * Blank-`url` entries are kept: store URLs are always blank by design after the
 * chat-processor strip, and the file-system cache (via `useToolCardImageUri`)
 * decides renderability. The renderer shows a terminal message when no cached
 * bytes exist instead of a broken image. Non-image mimes (application/pdf) are
 * dropped — they keep today's invisible behaviour.
 */
export function getToolImageAttachments(part: ToolPart): FilePart[] {
  if (part.state.status !== 'completed') {
    return [];
  }
  return (part.state.attachments ?? []).filter(
    item => item.mime.startsWith('image/') && shouldEmitToolAttachment(part.tool, item.mime)
  );
}

/**
 * Non-image file attachments on a completed tool part.
 *
 * Only returns attachments the processor gate retains (currently `send_file`).
 * Blank-`url` entries are kept; renderability is decided by the file-system
 * cache lookup.
 */
export function getToolFileAttachments(part: ToolPart): FilePart[] {
  if (part.state.status !== 'completed') {
    return [];
  }
  return (part.state.attachments ?? []).filter(
    item => !item.mime.startsWith('image/') && shouldEmitToolAttachment(part.tool, item.mime)
  );
}

/**
 * Clamp an image's intrinsic ratio so a tall screenshot still gets a usable
 * preview height in a tool card. `contentFit="contain"` letterboxes the rest.
 */
export function resolveImagePreviewAspectRatio(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return IMAGE_PREVIEW_FALLBACK_ASPECT_RATIO;
  }
  const ratio = width / height;
  if (ratio < IMAGE_PREVIEW_MIN_ASPECT_RATIO) {
    return IMAGE_PREVIEW_MIN_ASPECT_RATIO;
  }
  if (ratio > IMAGE_PREVIEW_MAX_ASPECT_RATIO) {
    return IMAGE_PREVIEW_MAX_ASPECT_RATIO;
  }
  return ratio;
}
