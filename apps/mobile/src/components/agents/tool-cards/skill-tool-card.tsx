import { View } from 'react-native';
import { BookOpen } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';

import { FixedPartRow } from '../fixed-part-row';
import { toolStatusLabel } from '../tool-status-label';
import { useToolDisplay } from '../use-tool-display';
import { ToolErrorText } from './tool-error-text';

const skillErrorSchema = z.string();

function skillErrorText(state: ToolPart['state'], fallback: string): string | undefined {
  if (state.status !== 'error') {
    return undefined;
  }
  const parsed = skillErrorSchema.safeParse(state.error);
  if (!parsed.success || parsed.data.trim() === '') {
    return fallback;
  }
  return parsed.data;
}

/**
 * Dedicated transcript row for a skill tool part: the skill name and its
 * status, never the raw skill input or output. It is informational only — a
 * skill call has no detail sheet to open — and surfaces a failure line when the
 * call errored.
 */
export function SkillToolCard({ part }: Readonly<{ part: ToolPart }>) {
  const { t } = useTranslation();
  const display = useToolDisplay(part);
  const label = display.subtitle ?? display.title;
  const error = skillErrorText(part.state, t('common.failed'));

  return (
    <View className="gap-1">
      <FixedPartRow
        icon={BookOpen}
        label={label}
        translatable={display.translatable}
        status={part.state.status}
        accessibilityLabel={t('agentChat.toolCard.accessibilityLabel', {
          name: label,
          status: toolStatusLabel(t, part.state.status),
        })}
      />
      <ToolErrorText error={error} />
    </View>
  );
}

/**
 * Defense-in-depth body for the part detail sheet: a skill call never opens the
 * sheet, and if a future caller mounts its body directly it still renders
 * nothing rather than projecting the skill arguments or completed output.
 */
export function SkillToolCardBody(_props: Readonly<{ part: ToolPart }>): null {
  return null;
}
