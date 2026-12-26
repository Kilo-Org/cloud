import { type LucideIcon } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';

import { FixedPartRow } from '../fixed-part-row';
import { useOpenPartDetail } from '../open-part-detail-context';
import { toolPartHasDetails } from '../tool-card-display';
import { toolStatusLabel } from '../tool-status-label';
import { useToolDisplay } from '../use-tool-display';

/**
 * Fixed-row wiring shared by every tool card: display projection, translated
 * accessibility label, optional badge, and detail-sheet navigation when the
 * part has details and the detail sheet context is mounted.
 */
export function ToolCardRow({ part, icon }: Readonly<{ part: ToolPart; icon: LucideIcon }>) {
  const openPartDetail = useOpenPartDetail();
  const { t } = useTranslation();
  const display = useToolDisplay(part);
  const hasDetails = toolPartHasDetails(part);
  const label = display.subtitle ?? display.title;

  return (
    <FixedPartRow
      icon={icon}
      label={label}
      translatable={display.translatable}
      {...(display.badge ? { badge: display.badge } : {})}
      status={part.state.status}
      accessibilityLabel={t('agentChat.toolCard.accessibilityLabel', {
        name: label,
        status: toolStatusLabel(t, part.state.status),
      })}
      onPress={
        hasDetails && openPartDetail
          ? () => {
              openPartDetail(part.id);
            }
          : undefined
      }
    />
  );
}
