import { View } from 'react-native';
import { Search } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';

import { FixedPartRow } from '../fixed-part-row';
import { useOpenPartDetail } from '../open-part-detail-context';
import { toolPartHasDetails } from '../tool-card-display';
import { toolStatusLabel } from '../tool-status-label';
import { buildResultRowsModel, type ResultRowsModel } from '../tool-list-model';
import { ToolResultRows } from '../tool-result-rows';
import { useToolDisplay } from '../use-tool-display';
import { ToolErrorText } from './tool-error-text';

/**
 * Sheet body for a glob tool part: one row per matched path with the `Found N`
 * summary as a muted caption (the `---` separator and truncation marker fold
 * into the model), plus the error. Renders only inside the detail sheet —
 * attachments and the pending/running status line live in `ToolPartDetailBody`.
 */
export function GlobToolCardBody({
  part,
  resultModel: providedResultModel,
}: Readonly<{ part: ToolPart; resultModel?: ResultRowsModel }>) {
  const output = part.state.status === 'completed' ? part.state.output : undefined;
  const error = part.state.status === 'error' ? part.state.error : undefined;
  const resultModel =
    providedResultModel ?? (output ? buildResultRowsModel(output, 'glob') : undefined);

  return (
    <View className="gap-2">
      {resultModel ? (
        <ToolResultRows
          caption={resultModel.caption}
          rows={resultModel.rows}
          truncated={resultModel.truncated}
        />
      ) : null}
      <ToolErrorText error={error} />
    </View>
  );
}

export function GlobToolCard({ part }: Readonly<{ part: ToolPart }>) {
  const openPartDetail = useOpenPartDetail();
  const { t } = useTranslation();
  const display = useToolDisplay(part);
  const hasDetails = toolPartHasDetails(part);

  return (
    <FixedPartRow
      icon={Search}
      label={display.subtitle ?? display.title}
      translatable={display.translatable}
      {...(display.badge ? { badge: display.badge } : {})}
      status={part.state.status}
      accessibilityLabel={t('agentChat.toolCard.accessibilityLabel', {
        name: display.subtitle ?? display.title,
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
