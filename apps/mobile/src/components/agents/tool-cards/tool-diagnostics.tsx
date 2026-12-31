import { readToolPartDiagnostics } from '@kilocode/app-shared/tool-detail';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { View } from 'react-native';

import { i18n } from '@/i18n';
import { Text } from '@/components/ui/text';
import { isolateBidiText } from '@/lib/bidi';
import { LTR_TEXT_DIRECTION } from '@/lib/rtl-text';

export {
  readToolDiagnostics,
  readToolPartDiagnostics,
  resolveToolPartFilePath,
} from '@kilocode/app-shared/tool-detail';

/**
 * Compact list of severity-1 file diagnostics for the Edit and Write detail
 * sheets. Renders nothing when the part carries no valid diagnostics.
 */
export function ToolDiagnostics({ part }: Readonly<{ part: ToolPart }>) {
  const diagnostics = readToolPartDiagnostics(part);
  if (diagnostics.length === 0) {
    return null;
  }

  const diagnosticLines = diagnostics
    .map(diagnostic => {
      const range = diagnostic.range
        ? ` [${diagnostic.range.start.line + 1}:${diagnostic.range.start.character + 1}]`
        : '';
      return `${i18n.t('agentChat.partDetail.diagnosticError')}${range} ${diagnostic.message}`;
    })
    .join('\n');
  const accessibilityLabel = `${i18n.t('agentChat.partDetail.fileDiagnostics')}\n${diagnosticLines}`;

  return (
    <View accessible accessibilityLabel={accessibilityLabel} className="gap-1">
      {diagnostics.map((diagnostic, index) => (
        <Text key={index} className="text-xs text-muted-foreground">
          <Text className="text-xs text-destructive">
            {i18n.t('agentChat.partDetail.diagnosticError')}
          </Text>
          {diagnostic.range ? (
            <Text className="font-mono text-xs" style={LTR_TEXT_DIRECTION}>
              {` [${diagnostic.range.start.line + 1}:${diagnostic.range.start.character + 1}]`}
            </Text>
          ) : null}{' '}
          <Text className="text-xs font-medium text-muted-foreground">
            {isolateBidiText(diagnostic.message)}
          </Text>
        </Text>
      ))}
    </View>
  );
}
