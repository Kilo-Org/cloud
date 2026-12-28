import * as ImageManipulator from 'expo-image-manipulator';

import { AGENT_ATTACHMENT_IMAGE_MAX_EDGE } from './constants';

/**
 * Decode an image with its longest edge at most `AGENT_ATTACHMENT_IMAGE_MAX_EDGE`
 * and return the rendered image; the caller releases it. The decoder is asked
 * for the bound, but a loader that ignores it would still hand back a
 * full-resolution image, so the rendered size is enforced again here. The
 * resize takes the rendered image rather than the URI: its pixels are already
 * decoded, and reading the file again would put a second full-resolution copy
 * in memory. The intermediate image is released here, including when the
 * resize render fails.
 */
export async function renderBoundedImage(uri: string): Promise<ImageManipulator.ImageRef> {
  const loaded = await ImageManipulator.ImageManipulator.manipulate(uri, {
    maxWidth: AGENT_ATTACHMENT_IMAGE_MAX_EDGE,
    maxHeight: AGENT_ATTACHMENT_IMAGE_MAX_EDGE,
  }).renderAsync();
  const { width, height } = loaded;
  const scale = Math.min(1, AGENT_ATTACHMENT_IMAGE_MAX_EDGE / Math.max(width, height));
  if (scale >= 1) {
    return loaded;
  }
  try {
    return await ImageManipulator.ImageManipulator.manipulate(loaded)
      .resize({ width: Math.round(width * scale), height: Math.round(height * scale) })
      .renderAsync();
  } finally {
    loaded.release();
  }
}
