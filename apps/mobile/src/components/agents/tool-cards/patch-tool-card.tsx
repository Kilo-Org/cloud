import { useMemo } from 'react';
import { View } from 'react-native';
import { FileDiff } from '@/components/ui/icons';
import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import { readToolDetailMarker } from '@kilocode/cloud-agent-sdk/tool-part-detail';
import { useTranslation } from 'react-i18next';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';

import { Text } from '@/components/ui/text';
import { markerPatchFilePaths } from '../tool-patch-marker-paths';
import { toolInputFields } from '../tool-input-fields';
import { resolveToolPresentationKind } from '../tool-presentation';
import { GenericToolCardBody } from './generic-tool-card';
import { ToolCardRow } from './tool-card-row';
import { ToolErrorText } from './tool-error-text';

// Bound for the generic fallback's input JSON block. A giant unparseable
// `patchText` must not hang the sheet; parseable patches are bounded by the
// patch model's file/line caps instead.
const PATCH_FALLBACK_CHARACTER_CAP = 100_000;

/**
 * Fallback body for a patch tool part that has no parseable preview model.
 * Parseable patches render through `ToolPartDetailBody`'s virtualized
 * `ToolPatchPreview` before this body is reached. The model is null when the
 * tool is not a patch name, `patchText` is absent, or the envelope does not
 * parse. A previewed part shortened before its closing envelope line still
 * carries the patched paths in the detail marker summary, so that fallback
 * lists the known files and marks the shortened input instead of printing only
 * the truncated input fragment. Otherwise the generic body prints the input
 * JSON so the sheet is never empty.
 *
 * Error state renders exactly one red line: the marker-summary path renders it
 * here, the generic fallback leaves it to `GenericToolCardBody`.
 */
export function PatchToolCardBody({ part }: Readonly<{ part: ToolPart }>) {
  const isPatchTool = resolveToolPresentationKind(part.tool) === 'patch';
  const input = part.state.input;
  const patchText = useMemo(
    () => {
      if (!isPatchTool) {
        return '';
      }
      return toolInputFields(part).patchText ?? '';
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- toolInputFields reads only the part input tracked here
    [isPatchTool, input]
  );
  const marker = useMemo(() => readToolDetailMarker(part), [part]);
  const markerPaths = markerPatchFilePaths(part, patchText) ?? [];
  const inputTruncated =
    marker?.omitted.some(path => path === 'input' || path.startsWith('input.')) ?? false;
  if (markerPaths.length > 0) {
    const error = part.state.status === 'error' ? part.state.error : undefined;
    return <PatchMarkerSummary paths={markerPaths} inputTruncated={inputTruncated} error={error} />;
  }

  return <GenericToolCardBody part={part} inputMaxLength={PATCH_FALLBACK_CHARACTER_CAP} />;
}

function PatchMarkerSummary({
  paths,
  inputTruncated,
  error,
}: Readonly<{
  paths: readonly string[];
  inputTruncated: boolean;
  error: string | undefined;
}>) {
  const { t } = useTranslation();
  return (
    <View className="gap-2">
      {paths.map((path, index) => (
        <View key={`${index}:${path}`} className="flex-row items-center gap-2 px-1 py-1">
          <Text className="font-mono text-xs font-medium text-foreground">
            {cloudAgentFileLabel(path)}
          </Text>
        </View>
      ))}
      {inputTruncated ? (
        <Text
          accessibilityLabel={t('common.contentTruncated')}
          className="mt-1 text-xs text-muted-foreground"
        >
          {t('common.truncated')}
        </Text>
      ) : null}
      <ToolErrorText error={error} />
    </View>
  );
}

export function PatchToolCard({ part }: Readonly<{ part: ToolPart }>) {
  return <ToolCardRow part={part} icon={FileDiff} />;
}
