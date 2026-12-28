import type { ReasoningEffort, ReasoningOption } from '@kilocode/db/schema-types';

export function effortOptions(...values: ReasoningEffort[]): ReasoningOption[] {
  return [{ type: 'effort', values }];
}

export const REASONING_TOGGLE: ReasoningOption[] = [{ type: 'toggle' }];
