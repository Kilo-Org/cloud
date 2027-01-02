import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Pressable, View } from 'react-native';

import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { reportRenderBoundaryError } from '@/lib/telemetry/render-error-reporting';
import { cn } from '@/lib/utils';

type Props = {
  attachmentId: string;
  filename: string;
  onRemove: (id: string) => void;
  children: ReactNode;
};

type State = {
  hasError: boolean;
};

/**
 * Keeps one attachment from taking the composer down with it. A chip that
 * cannot render becomes a compact card that names the failure and removes the
 * file when tapped, so the draft, the input, the other chips and Back stay
 * usable — the alternative was the root error screen, which left Retry as the
 * only way out and dropped the picked photo.
 */
export class AttachmentChipErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  // eslint-disable-next-line class-methods-use-this -- React lifecycle requires instance method
  override componentDidCatch(error: unknown, errorInfo: ErrorInfo): void {
    reportRenderBoundaryError(error, {
      componentStack: errorInfo.componentStack,
      subsystem: 'agent-attachments',
      operation: 'render_chip',
    });
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <View className="relative mr-2">
          {/* The wrapper is exactly the chip's height, so React Native would
           * clip any hitSlop at its bounds; the chip carries the 44pt target
           * on its own box instead. */}
          <Pressable
            className={cn(
              TOUCH_TARGET_CLASS,
              'w-48 items-center justify-center rounded-md border border-danger-tile-border bg-danger-tile-bg px-2 active:opacity-70'
            )}
            accessibilityRole="button"
            accessibilityLabel={i18n.t('chat.attachment.attachFailed')}
            accessibilityHint={i18n.t('agentChat.attachmentPreview.removeAttachment', {
              filename: this.props.filename,
            })}
            onPress={() => {
              this.props.onRemove(this.props.attachmentId);
            }}
          >
            <Text numberOfLines={2} variant="caption" className="text-center text-destructive">
              {i18n.t('chat.attachment.attachFailed')}
            </Text>
          </Pressable>
        </View>
      );
    }
    return this.props.children;
  }
}
