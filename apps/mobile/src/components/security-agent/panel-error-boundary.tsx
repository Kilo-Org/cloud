import { Component, type ErrorInfo, type ReactNode } from 'react';

import { QueryError } from '@/components/query-error';
import { reportRenderBoundaryError } from '@/lib/telemetry/render-error-reporting';

type Props = {
  children: ReactNode;
  /** The local recovery action (refetch the panel's query). The parent remounts the boundary through its `key` so the fallback resets. */
  onRetry: () => void;
  /** Overrides the fallback's i18n key (the Remediation tab passes its own couldNotLoad copy). */
  fallbackMessage?: string;
};

type State = {
  hasError: boolean;
};

/**
 * Local render-error boundary for the finding detail's Analysis and
 * Remediation panel bodies. A throw in a panel's render (an unexpected
 * analysis payload shape reaching the markdown/HTML render path) has no
 * closer boundary and would otherwise reach the app's root error boundary,
 * which replaces the whole app with the global error screen and drops the
 * open finding. This boundary degrades to the panel's own retryable error
 * state — the screen header, the tabs, and the finding stay mounted.
 */
export class PanelErrorBoundary extends Component<Props, State> {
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
      subsystem: 'security-agent-finding-detail',
      operation: 'render_panel',
    });
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <QueryError
          message={this.props.fallbackMessage ?? 'securityAgent.analysis.couldNotLoad'}
          onRetry={this.props.onRetry}
        />
      );
    }
    return this.props.children;
  }
}
