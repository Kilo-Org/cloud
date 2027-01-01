import { formatEditorUrl, type EditorOption } from '@/lib/editorOptions';

export function buildOpenInEditorUrl(
  editor: EditorOption,
  sessionId: string,
  pathOverride?: string
): string {
  return formatEditorUrl(editor, pathOverride || `/fork?id=${sessionId}`);
}
