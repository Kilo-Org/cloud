function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

export function scheduledTaskTitle(
  tool: string,
  input: Record<string, unknown>
): string | undefined {
  switch (tool) {
    case 'cancel_wakeup':
      return text(input.action) === 'cancel' ? 'Cancel wakeup' : 'List wakeups';
    case 'schedule_wakeup':
      return 'Schedule wakeup';
    case 'cron_create':
      return 'Create cron task';
    case 'cron_list':
      return 'List cron tasks';
    case 'cron_delete':
      return 'Delete cron task';
    default:
      return undefined;
  }
}
