import { View } from 'react-native';
import { FilePlus } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/ui/text';
import { languageForPath } from '@/lib/pr-review/diff/highlight';

import { CodeBlock } from '../code-block';
import { ReadMarkdownBody } from '../read-markdown-body';
import { isMarkdownPath } from '../read-tool-markdown';
import { toolInputFields } from '../tool-input-fields';
import { ToolCardRow } from './tool-card-row';
import { ToolDiagnostics } from './tool-diagnostics';
import { ToolErrorText } from './tool-error-text';

const WRITE_CODE_CHARACTER_CAP = 50_000;

/**
 * Sheet body for a write tool part: markdown or highlighted code from
 * `input.content`, plus the error. Diff preview is gone. Renders only inside
 * the detail sheet — attachments and the pending/running status line live in
 * `ToolPartDetailBody`.
 */
export function WriteToolCardBody({ part }: Readonly<{ part: ToolPart }>) {
  const { t } = useTranslation();
  const fields = toolInputFields(part);
  const filePath = fields.filePath ?? '';
  const content = fields.content ?? '';
  const error = part.state.status === 'error' ? part.state.error : undefined;
  const isFinal = part.state.status === 'completed' || part.state.status === 'error';

  let body: React.ReactNode = null;
  if (content === '' && !isFinal) {
    // Pending or running: the write has not finished, so the file is not yet
    // known to be empty. `ToolPartDetailBody` already shows the status line.
  } else if (isMarkdownPath(filePath)) {
    body = <ReadMarkdownBody body={{ text: content, footer: undefined }} />;
  } else if (content === '') {
    body = (
      <Text className="text-xs text-muted-foreground">{t('agentChat.filePart.fileEmpty')}</Text>
    );
  } else {
    body = (
      <CodeBlock
        code={content}
        language={languageForPath(filePath)}
        maxLength={WRITE_CODE_CHARACTER_CAP}
      />
    );
  }

  return (
    <View className="gap-2">
      {body}
      <ToolDiagnostics part={part} />
      <ToolErrorText error={error} />
    </View>
  );
}

export function WriteToolCard({ part }: Readonly<{ part: ToolPart }>) {
  return <ToolCardRow part={part} icon={FilePlus} />;
}
