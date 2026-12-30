import { type ReactNode, useMemo } from 'react';
import { View } from 'react-native';
import { Eye } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';

import { getLanguageSnapshot, i18n } from '@/i18n';
import { Text } from '@/components/ui/text';
import { languageForPath } from '@/lib/pr-review/diff/highlight';

import { CodeBlock } from '../code-block';
import { ReadMarkdownBody } from '../read-markdown-body';
import {
  buildMarkdownBody,
  buildReadCodeBody,
  isMarkdownPath,
  type ReadCodeBody,
  type ReadFileDisplay,
  resolveReadFileDisplay,
} from '../read-tool-markdown';
import { READ_CODE_CHARACTER_CAP } from '../mono-scroll-block-model';
import { getToolImageAttachments } from '../tool-card-attachments';
import { toolInputFields } from '../tool-input-fields';
import { ToolCardRow } from './tool-card-row';
import { ToolErrorText } from './tool-error-text';

// A completed code read can exceed what a detail sheet renders comfortably;
// the cap keeps highlighting and layout bounded, and the hit shows the shared
// Truncated marker.

/**
 * The code body per the read precedence chain: a parseable display (empty
 * text → the muted empty line, else highlighted CodeBlock + footer), else the
 * raw output as a highlighted CodeBlock. Returns null when neither exists.
 */
function renderReadCodeBody(
  codeBody: ReadCodeBody | undefined,
  output: string | undefined,
  filePath: string
): ReactNode | null {
  if (codeBody) {
    if (codeBody.text === '') {
      return (
        <Text className="text-xs text-muted-foreground">
          {i18n.t('agentChat.filePart.fileEmpty')}
        </Text>
      );
    }
    return (
      <View className="gap-2">
        <CodeBlock
          code={codeBody.text}
          language={languageForPath(codeBody.path || filePath)}
          maxLength={READ_CODE_CHARACTER_CAP}
        />
        {codeBody.footer ? (
          <Text className="text-xs text-muted-foreground">{codeBody.footer}</Text>
        ) : null}
      </View>
    );
  }
  if (output) {
    return (
      <CodeBlock
        code={output}
        language={languageForPath(filePath)}
        maxLength={READ_CODE_CHARACTER_CAP}
      />
    );
  }
  return null;
}

/**
 * Sheet body for a read tool part: the markdown body for markdown paths, the
 * highlighted code body for other files (skipped for image reads), plus the
 * error. Image attachments render above via `ToolPartDetailBody`. Renders only
 * inside the detail sheet — the pending/running status line lives in
 * `ToolPartDetailBody`.
 */
export function ReadToolCardBody({
  part,
  readDisplay,
}: Readonly<{ part: ToolPart; readDisplay?: ReadFileDisplay | null }>) {
  const status = part.state.status;
  const input = part.state.input;
  const completedOutput = part.state.status === 'completed' ? part.state.output : undefined;
  const completedMetadata = part.state.status === 'completed' ? part.state.metadata : undefined;
  const metadataDisplay = completedMetadata?.display;
  const fields = useMemo(
    () => toolInputFields(part),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- toolInputFields reads only the part input tracked here
    [input]
  );
  const filePath = fields.filePath ?? '';
  const resolvedDisplay = useMemo(
    () => (readDisplay !== undefined ? (readDisplay ?? undefined) : resolveReadFileDisplay(part)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resolveReadFileDisplay reads only completed status, display metadata and output tracked here
    [readDisplay, status, completedOutput, metadataDisplay]
  );
  const isMarkdown = isMarkdownPath(filePath);
  const hasImages = getToolImageAttachments(part).length > 0;
  const error = part.state.status === 'error' ? part.state.error : undefined;
  const markdownBody = useMemo(
    () => (isMarkdown && resolvedDisplay ? buildMarkdownBody(resolvedDisplay) : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- buildMarkdownBody resolves locale-specific footer copy, so the language snapshot must invalidate the memo
    [isMarkdown, resolvedDisplay, getLanguageSnapshot()]
  );
  const codeBody = useMemo(
    () =>
      !isMarkdown && !hasImages && resolvedDisplay ? buildReadCodeBody(resolvedDisplay) : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- buildReadCodeBody resolves locale-specific footer copy, so the language snapshot must invalidate the memo
    [isMarkdown, hasImages, resolvedDisplay, getLanguageSnapshot()]
  );

  return (
    <View className="gap-2">
      {markdownBody ? <ReadMarkdownBody body={markdownBody} /> : null}
      {/* An image read's output is only "Image read successfully" — the image itself
          is the content, so the code body would be noise. */}
      {markdownBody === undefined && !hasImages
        ? renderReadCodeBody(codeBody, completedOutput, filePath)
        : null}
      <ToolErrorText error={error} />
    </View>
  );
}

export function ReadToolCard({ part }: Readonly<{ part: ToolPart }>) {
  return <ToolCardRow part={part} icon={Eye} />;
}
