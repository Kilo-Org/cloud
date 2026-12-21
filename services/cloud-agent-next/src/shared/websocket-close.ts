// Re-export the canonical runtime-neutral close normalization for existing relative importers.
export {
  closeWebSocketQuietly,
  sendableCloseCode,
  sendableCloseReason,
} from '@kilocode/worker-utils/websocket-close';
