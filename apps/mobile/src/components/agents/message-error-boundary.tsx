import { Component, type ErrorInfo, type ReactNode } from 'react';
import { View } from 'react-native';

import { i18n } from '@/i18n';
import { Text } from '@/components/ui/text';
import { reportRenderBoundaryError } from '@/lib/telemetry/render-error-reporting';

type Props = {
  children: ReactNode;
  /**
   * Resets the error state when this value changes. Recycled list cells can
   * reuse the boundary instance for a different item, so a recovered cell must
   * clear a previous item's failure instead of staying on the fallback tile.
   */
  resetKey?: unknown;
};

type State = {
  hasError: boolean;
  resetKey: unknown;
};

export class MessageErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, resetKey: props.resetKey };
  }

  static getDerivedStateFromProps(
    nextProps: Readonly<{ resetKey?: unknown }>,
    state: State
  ): Partial<State> | null {
    if (nextProps.resetKey === state.resetKey) {
      return null;
    }
    return { hasError: false, resetKey: nextProps.resetKey };
  }

  static getDerivedStateFromError(): Partial<State> {
    return { hasError: true };
  }

  // eslint-disable-next-line class-methods-use-this -- React lifecycle requires instance method
  override componentDidCatch(error: unknown, errorInfo: ErrorInfo): void {
    reportRenderBoundaryError(error, {
      componentStack: errorInfo.componentStack,
      subsystem: 'agent-message-render',
      operation: 'render_part',
    });
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <View className="rounded-lg border border-danger-tile-border bg-danger-tile-bg px-3 py-2">
          <Text className="text-xs text-destructive">
            {i18n.t('agentChat.messageErrorBoundary.failedToRender')}
          </Text>
        </View>
      );
    }
    return this.props.children;
  }
}
