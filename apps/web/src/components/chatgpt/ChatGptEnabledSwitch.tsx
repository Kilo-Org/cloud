'use client';

import * as React from 'react';
import { useId } from 'react';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';

export const CHATGPT_ENABLED_LABEL = 'Use for requests';
export const CHATGPT_TURNED_OFF_BADGE_LABEL = 'Turned off';

/**
 * Turns a connected ChatGPT connection on or off without disconnecting it. A
 * connection that is off keeps its sign-in, and requests skip it until it is
 * turned back on.
 */
export function ChatGptEnabledSwitch({
  enabled,
  isUpdating,
  onEnabledChange,
}: {
  enabled: boolean;
  isUpdating?: boolean;
  onEnabledChange?: (enabled: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <Switch
        id={id}
        checked={enabled}
        onCheckedChange={onEnabledChange}
        disabled={isUpdating || !onEnabledChange}
      />
      <Label htmlFor={id}>{CHATGPT_ENABLED_LABEL}</Label>
    </div>
  );
}
