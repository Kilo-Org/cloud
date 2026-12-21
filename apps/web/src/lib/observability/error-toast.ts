import posthog from 'posthog-js';
import { toast } from 'sonner';
import {
  ANALYTICS_EVENT_SCHEMAS,
  UX_FAILURE_EVENT,
  UX_FAILURE_FLOWS,
  UX_FAILURE_STEPS,
  type UxFailureCode,
  type UxFailureFlow,
  type UxFailureStep,
} from '@kilocode/app-shared/analytics';

export interface ShowErrorToastOptions {
  description?: string;
  flow?: UxFailureFlow;
  step?: UxFailureStep;
}

export function showErrorToast(
  code: UxFailureCode,
  message: string,
  options?: ShowErrorToastOptions
): void {
  toast.error(message, options?.description ? { description: options.description } : undefined);
  const flow =
    options?.flow && (UX_FAILURE_FLOWS as readonly string[]).includes(options.flow)
      ? options.flow
      : undefined;
  const step =
    options?.step && (UX_FAILURE_STEPS as readonly string[]).includes(options.step)
      ? options.step
      : undefined;
  const payload = {
    surface: 'web' as const,
    code,
    ...(flow ? { flow } : {}),
    ...(step ? { step } : {}),
  };
  const parsed = ANALYTICS_EVENT_SCHEMAS[UX_FAILURE_EVENT].safeParse(payload);
  if (parsed.success) {
    posthog.capture(UX_FAILURE_EVENT, parsed.data);
  }
}
