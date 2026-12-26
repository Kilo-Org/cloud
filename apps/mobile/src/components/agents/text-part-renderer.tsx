import { hasNonWhitespaceText } from './part-types';
import { ChatMarkdownText } from './chat-markdown-text';

export function TextPartRenderer({
  text,
  documentDirection,
}: Readonly<{ text: string; documentDirection?: 'ltr' }>) {
  if (!hasNonWhitespaceText(text)) {
    return null;
  }

  // selectable={false}: the message Pressable's long-press copy sheet and iOS
  // native text selection would both trigger on the same gesture otherwise.
  return (
    <ChatMarkdownText
      value={text}
      variant="assistant"
      documentDirection={documentDirection}
      selectable={false}
    />
  );
}
