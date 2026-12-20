import type { AgentStatus, CloudStatus, SdkStatusMessageCode } from './types';
import { statusMessageFor } from './status-copy';

export type SessionStatusIndicator = {
  type: 'error' | 'warning' | 'info' | 'progress';
  message: string;
  timestamp: number;
  commitHash?: string;
  code?: SdkStatusMessageCode;
  /**
   * The server's own reason when `code` is a generic one the SDK has no copy
   * for. Optional: clients that render `message` alone keep their exact text.
   */
  detail?: string;
};

function indicator(
  type: SessionStatusIndicator['type'],
  code: SdkStatusMessageCode,
  timestamp: number,
  message?: string
): SessionStatusIndicator {
  return {
    type,
    message: message ?? statusMessageFor(code),
    timestamp,
    ...(message === undefined ? { code } : {}),
  };
}

export function indicatorForCloudStatus(cs: CloudStatus): SessionStatusIndicator | null {
  const now = Date.now();
  if (cs.type === 'preparing')
    return indicator('progress', 'setting-up-environment', now, cs.message);
  if (cs.type === 'finalizing') return indicator('progress', 'wrapping-up', now, cs.message);
  if (cs.type === 'error') {
    // The DO writes this text, so it carries no SDK copy code.
    return { type: 'error', message: cs.message, timestamp: now };
  }
  return null; // 'ready' — no indicator
}

export function indicatorForStatus(s: AgentStatus): SessionStatusIndicator | null {
  const now = Date.now();
  if (s.type === 'autocommit') {
    const kind = s.step === 'failed' ? 'error' : s.step === 'completed' ? 'info' : 'progress';
    return {
      type: kind,
      message: s.message,
      timestamp: now,
      ...(s.step === 'completed' && s.commitHash ? { commitHash: s.commitHash } : {}),
      ...(s.code ? { code: s.code } : {}),
    } satisfies SessionStatusIndicator;
  }
  if (s.type === 'disconnected') {
    // A drop the transport recovers from on its own is a warning: the session
    // is still alive and the socket is already reopening.
    if (s.reconnecting === true) return indicator('warning', 'agent-connection-reconnecting', now);
    if (s.code === 'connection-lost') {
      // The exhausted loss carries the classified connection copy, so the
      // indicator and the error sink state the same message.
      return indicator('error', 'connection-lost', now);
    }
    return indicator('error', 'agent-connection-lost', now);
  }
  if (s.type === 'error')
    return {
      type: 'error',
      message: s.message,
      timestamp: now,
      ...(s.code ? { code: s.code } : {}),
    };
  if (s.type === 'interrupted') return indicator('info', 'session-stopped', now);
  // A scheduled session renders no bottom-bar indicator: the session-detail
  // connection row owns that reading.
  if (s.type === 'scheduled') return null;
  return null;
}
