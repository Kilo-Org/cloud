import { z } from 'zod';

/*
 * Trust boundary for the extension's runtime.onMessage listeners. Today only the extension's own
 * pages (the side panel) can reach them — there is no externally_connectable and no content script.
 * Accept only same-extension senders whose reported location is an extension page, so adding a
 * content script later can't silently widen access to dangerous message paths: a content script
 * shares the extension `id` but reports the host page's web origin, while an extension page
 * reports an extension-scheme origin (`chrome-extension://` on Chrome, `moz-extension://` on
 * Firefox).
 */
const extensionSchemeSchema = z
  .string()
  .refine(value => value.startsWith('chrome-extension://') || value.startsWith('moz-extension://'));

const extensionSenderSchema = z.object({
  id: z.string().optional(),
  origin: z.unknown().optional(),
  url: z.unknown().optional(),
});

export const isTrustedExtensionSender = (sender: unknown, runtimeId?: string): boolean => {
  if (runtimeId === undefined || runtimeId === '') {
    return false;
  }

  const parsed = extensionSenderSchema.safeParse(sender);

  if (!parsed.success) {
    return false;
  }

  const { id, origin, url } = parsed.data;

  if (id !== runtimeId) {
    return false;
  }

  const originIsExtension = extensionSchemeSchema.safeParse(origin).success;
  const urlIsExtension = extensionSchemeSchema.safeParse(url).success;

  // The id check already pins same-extension, so location only separates extension pages from
  // Content scripts: every reported location must be an extension page.
  const originContradicts = origin !== undefined && !originIsExtension;
  const urlContradicts = url !== undefined && !urlIsExtension;

  return !originContradicts && !urlContradicts && (originIsExtension || urlIsExtension);
};
