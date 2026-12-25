/**
 * Strip the `<available_images>...</available_images>` XML block appended to
 * user messages that have image attachments. The block is only meaningful
 * to the AI agent; it should not be shown in the UI.
 */
export function stripImageContext(text: string): string {
  return text.replace(/\n*<available_images>[\s\S]*?<\/available_images>\s*$/, '');
}

/**
 * True when a message's ask subtype represents a Kilo CLI tool execution
 * (`tool`, `use_mcp_tool`, or `command`).
 */
export function isToolAskSubtype(ask: string | undefined): boolean {
  return ask === 'tool' || ask === 'use_mcp_tool' || ask === 'command';
}
