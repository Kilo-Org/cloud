import { parseTerminalFrame, type TerminalFrame } from './terminal-protocol';

/** The socket `TerminalConnection` drives; `openTerminalSocket` is the only production one. */
export type TerminalSocket = {
  send(bytes: Uint8Array): void;
  close(code: number, reason: string): void;
  onOpen(listener: () => void): void;
  onMessage(listener: (frame: TerminalFrame) => void): void;
  onError(listener: () => void): void;
  onClose(listener: (event: { code: number; reason: string }) => void): void;
};

/**
 * Wraps the platform WebSocket so the connection sees only the events it uses.
 * The wrapper is also where binary frames are asked for, which a pty stream
 * needs and the default `blob` type would turn into an unreadable payload.
 */
export function openTerminalSocket(url: string): TerminalSocket {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';

  return {
    send: bytes => {
      socket.send(bytes);
    },
    close: (code, reason) => {
      socket.close(code, reason);
    },
    onOpen: listener => {
      socket.addEventListener('open', () => {
        listener();
      });
    },
    onMessage: listener => {
      socket.addEventListener('message', event => {
        const frame = parseTerminalFrame(event.data);
        if (frame !== null) {
          listener(frame);
        }
      });
    },
    onError: listener => {
      socket.addEventListener('error', () => {
        listener();
      });
    },
    onClose: listener => {
      socket.addEventListener('close', event => {
        listener({ code: event.code, reason: event.reason });
      });
    },
  };
}
