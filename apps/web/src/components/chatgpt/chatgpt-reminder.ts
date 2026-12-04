export function isChatGptReminderPath(pathname: string): boolean {
  return !pathname.startsWith('/organizations') && !pathname.startsWith('/byok');
}
