const IMAGE_CONTEXT_OPEN = '<available_images>';
const IMAGE_CONTEXT_CLOSE = '</available_images>';

export function isWhitespaceCode(code: number): boolean {
  return (
    (code >= 9 && code <= 13) ||
    code === 32 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/**
 * Strip the `<available_images>...</available_images>` XML block appended to
 * user messages that have image attachments. The block is only meaningful
 * to the AI agent; it should not be shown in the UI.
 */
export function stripImageContext(text: string): string {
  let end = text.length;
  while (end > 0 && isWhitespaceCode(text.charCodeAt(end - 1))) end--;
  const closeStart = end - IMAGE_CONTEXT_CLOSE.length;
  if (closeStart < 0 || !text.startsWith(IMAGE_CONTEXT_CLOSE, closeStart)) return text;
  const openStart = text.indexOf(IMAGE_CONTEXT_OPEN);
  if (openStart === -1 || openStart >= closeStart) return text;
  let start = openStart;
  while (start > 0 && text.charCodeAt(start - 1) === 10) start--;
  return text.slice(0, start);
}

/**
 * True when a message's ask subtype represents a Kilo CLI tool execution
 * (`tool`, `use_mcp_tool`, or `command`).
 */
export function isToolAskSubtype(ask: string | undefined): boolean {
  return ask === 'tool' || ask === 'use_mcp_tool' || ask === 'command';
}
