export const SYSTEM_PROMPT_PREFIX_MAX_LENGTH = 200;
export const USER_PROMPT_PREFIX_MAX_LENGTH = 800;

export function classifierPromptPrefix(
  value: string | null | undefined,
  maxLength: number
): string | null {
  if (value == null) return null;
  const prefix = value.slice(0, maxLength);
  const finalCodeUnit = prefix.charCodeAt(prefix.length - 1);
  return finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff ? prefix.slice(0, -1) : prefix;
}
