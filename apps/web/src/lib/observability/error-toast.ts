import posthog from 'posthog-js';
import { toast } from 'sonner';
import {
  ANALYTICS_EVENT_SCHEMAS,
  UX_FAILURE_EVENT,
  type UxFailureCode,
} from '@kilocode/app-shared/analytics';

export interface ShowErrorToastOptions {
  description?: string;
  flow?: string;
  step?: string;
}

export function showErrorToast(
  code: UxFailureCode,
  message: string,
  options?: ShowErrorToastOptions
): void {
  toast.error(message, options?.description ? { description: options.description } : undefined);
  const payload = {
    surface: 'web' as const,
    code,
    ...(options?.flow ? { flow: options.flow } : {}),
    ...(options?.step ? { step: options.step } : {}),
  };
  const parsed = ANALYTICS_EVENT_SCHEMAS[UX_FAILURE_EVENT].safeParse(payload);
  if (parsed.success) {
    posthog.capture(UX_FAILURE_EVENT, parsed.data);
  }
}
