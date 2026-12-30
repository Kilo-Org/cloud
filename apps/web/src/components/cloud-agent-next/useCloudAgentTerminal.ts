'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { FitAddon, Terminal } from 'ghostty-web';
import { CLOUD_AGENT_NEXT_WS_URL } from '@kilocode/web-shared/lib/constants';
import { useTRPC } from '@/lib/trpc/utils';
import {
  SANDBOX_STATUS_DETAIL_MESSAGES,
  type SandboxLifecycleStatus,
} from '@/routers/cloud-agent-next-schemas';
import { subscribeSandboxStatus } from './sandbox-status-push';
import { loadGhostty } from './ghostty-wasm';
import type { TerminalClientFailureCode } from '@/lib/cloud-agent-next/terminal-client-failure';
import {
  classifyTerminalCreateError,
  classifyTerminalSocketClose,
  getTerminalReconnectDelayMs,
  isPtyControlFrame,
  resolveCloudAgentTerminalWsUrl,
} from './terminal-utils';
import {
  createPersistentTerminalProtocol,
  isPersistentTerminalGreeting,
  type PersistentTerminalEffect,
} from './persistent-terminal-protocol';

export type TerminalStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'sleeping'
  | 'disconnected'
  | 'exited'
  | 'error';

type CloudAgentTerminalResult = {
  terminalRef: RefObject<HTMLDivElement | null>;
  status: TerminalStatus;
  statusText: string;
  connected: boolean;
  reconnect: () => void;
};

const RESIZE_DEBOUNCE_MS = 150;
const MAX_PENDING_RAW_INPUT = 1024;
const MAX_RESTORED_PTY_RETRIES = 1;
const PERSISTENT_REPLAY_TIMEOUT_MS = 10_000;
const MAX_DEFERRED_OUTPUT_BYTES = 64 * 1024;
const MAX_DEFERRED_OUTPUT_CHUNKS = 64;
const reportedTerminalFailures = new Set<TerminalClientFailureCode>();

// kwf:deferred-output-start
/**
 * Buffers terminal output for a hidden pane, bounded by both byte count and
 * chunk count. Flushes coalesce adjacent writes of the same kind so a burst of
 * hidden frames reaches the emulator in far fewer calls, without reordering
 * writes relative to emulator resizes.
 */
export function createDeferredTerminalOutput(options: {
  maxBytes: number;
  maxChunks: number;
  onWrite: (data: string | Uint8Array, suppressResponses?: boolean) => void;
  onResize: (cols: number, rows: number) => void;
}) {
  type WriteOp = { data: string | Uint8Array; suppressResponses: boolean };
  type ResizeOp = { cols: number; rows: number };
  const maxBytes = options.maxBytes;
  const maxChunks = options.maxChunks;
  let items: Array<WriteOp | ResizeOp> = [];
  let bytes = 0;

  function isResize(item: WriteOp | ResizeOp): item is ResizeOp {
    return !('data' in item);
  }

  function utf8Length(value: string): number {
    let length = 0;
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code < 0x80) length += 1;
      else if (code < 0x800) length += 2;
      else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
        const next = value.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          length += 4;
          index += 1;
          continue;
        }
        length += 3;
      } else length += 3;
    }
    return length;
  }

  function dataBytes(data: string | Uint8Array): number {
    return typeof data === 'string' ? utf8Length(data) : data.byteLength;
  }

  function emitWrite(writeItems: Array<string | Uint8Array>, suppressResponses: boolean) {
    if (writeItems.length === 0) return;
    if (writeItems.length === 1) {
      options.onWrite(writeItems[0], suppressResponses);
      return;
    }
    if (typeof writeItems[0] === 'string') {
      let joined = '';
      for (const item of writeItems) joined += item as string;
      options.onWrite(joined, suppressResponses);
      return;
    }
    let total = 0;
    for (const item of writeItems) total += (item as Uint8Array).byteLength;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const item of writeItems) {
      const chunk = item as Uint8Array;
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    options.onWrite(merged, suppressResponses);
  }

  function flush() {
    if (items.length === 0) return;
    const pending = items;
    items = [];
    bytes = 0;
    let writeItems: Array<string | Uint8Array> = [];
    let writeKind: 'string' | 'bytes' | null = null;
    let writeSuppress = false;
    const flushWrites = () => {
      emitWrite(writeItems, writeSuppress);
      writeItems = [];
      writeKind = null;
    };
    for (const item of pending) {
      if (isResize(item)) {
        flushWrites();
        options.onResize(item.cols, item.rows);
        continue;
      }
      const kind = typeof item.data === 'string' ? 'string' : 'bytes';
      if (writeKind !== null && (writeKind !== kind || writeSuppress !== item.suppressResponses)) {
        flushWrites();
      }
      writeKind = kind;
      writeSuppress = item.suppressResponses;
      writeItems.push(item.data);
    }
    flushWrites();
  }

  return {
    write(data: string | Uint8Array, suppressResponses = false) {
      const size = dataBytes(data);
      if (size > maxBytes) {
        flush();
        options.onWrite(data, suppressResponses);
        return;
      }
      if (items.length >= maxChunks || bytes + size > maxBytes) flush();
      items.push({ data, suppressResponses });
      bytes += size;
    },
    resize(cols: number, rows: number) {
      if (items.length >= maxChunks) flush();
      items.push({ cols, rows });
    },
    flush,
    clear() {
      items = [];
      bytes = 0;
    },
  };
}
// kwf:deferred-output-end

/**
 * How one connection streams. A Kilo v2 terminal opens with a snapshot and
 * speaks the persistent PTY protocol; any other first message is raw output.
 */
type TerminalStreamMode = 'pending' | 'raw' | 'persistent';

export function useCloudAgentTerminal({
  cloudAgentSessionId,
  sandboxScopeId,
  organizationId,
  enabled,
  active,
  restoredPtyId,
  onPtyIdChange,
}: {
  cloudAgentSessionId: string | null | undefined;
  /** The worktree scope its chats share; falls back to the chat id. */
  sandboxScopeId?: string | null;
  organizationId?: string;
  enabled: boolean;
  active: boolean;
  /** A PTY from an earlier page, which the terminal attaches to before it creates one. */
  restoredPtyId?: string;
  onPtyIdChange?: (ptyId: string | null) => void;
}): CloudAgentTerminalResult {
  const trpc = useTRPC();
  const [status, setStatus] = useState<TerminalStatus>('disconnected');
  const [statusText, setStatusText] = useState('Disconnected');
  // The status subscription ends on a refused ticket. A user recovery restarts it,
  // but it never retries a refusal in the background.
  const [statusRestartKey, setStatusRestartKey] = useState(0);
  const terminalRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const terminalInstanceRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const intentionalCloseRef = useRef(false);
  const ptyIdRef = useRef<string | null>(null);
  const activeRef = useRef(active);
  const reconnectNowRef = useRef<() => void>(() => {});
  const refitRef = useRef<() => void>(() => {});
  const flushDeferredOutputRef = useRef<() => void>(() => {});
  const applySandboxStatusRef = useRef<(status: SandboxLifecycleStatus) => void>(() => {});
  const sleepingRef = useRef(false);
  const resumeWhenActiveRef = useRef(false);

  const restoredPtyIdRef = useRef(restoredPtyId);
  const onPtyIdChangeRef = useRef(onPtyIdChange);

  activeRef.current = active;
  restoredPtyIdRef.current = restoredPtyId;
  onPtyIdChangeRef.current = onPtyIdChange;

  const personalCreate = useMutation(trpc.cloudAgentNext.createTerminal.mutationOptions());
  const orgCreate = useMutation(trpc.organizations.cloudAgentNext.createTerminal.mutationOptions());
  const personalRefreshTicket = useMutation(
    trpc.cloudAgentNext.refreshTerminalTicket.mutationOptions()
  );
  const orgRefreshTicket = useMutation(
    trpc.organizations.cloudAgentNext.refreshTerminalTicket.mutationOptions()
  );
  const personalResize = useMutation(trpc.cloudAgentNext.resizeTerminal.mutationOptions());
  const orgResize = useMutation(trpc.organizations.cloudAgentNext.resizeTerminal.mutationOptions());
  const personalClose = useMutation(trpc.cloudAgentNext.closeTerminal.mutationOptions());
  const orgClose = useMutation(trpc.organizations.cloudAgentNext.closeTerminal.mutationOptions());
  const reportFailure = useMutation(
    trpc.cloudAgentNext.reportTerminalClientFailure.mutationOptions({ retry: false })
  );

  const personalCreateRef = useRef(personalCreate.mutateAsync);
  const orgCreateRef = useRef(orgCreate.mutateAsync);
  const personalRefreshTicketRef = useRef(personalRefreshTicket.mutateAsync);
  const orgRefreshTicketRef = useRef(orgRefreshTicket.mutateAsync);
  const personalResizeRef = useRef(personalResize.mutate);
  const orgResizeRef = useRef(orgResize.mutate);
  const personalCloseRef = useRef(personalClose.mutate);
  const orgCloseRef = useRef(orgClose.mutate);
  const reportFailureRef = useRef(reportFailure.mutate);

  personalCreateRef.current = personalCreate.mutateAsync;
  orgCreateRef.current = orgCreate.mutateAsync;
  personalRefreshTicketRef.current = personalRefreshTicket.mutateAsync;
  orgRefreshTicketRef.current = orgRefreshTicket.mutateAsync;
  personalResizeRef.current = personalResize.mutate;
  orgResizeRef.current = orgResize.mutate;
  personalCloseRef.current = personalClose.mutate;
  orgCloseRef.current = orgClose.mutate;
  reportFailureRef.current = reportFailure.mutate;

  const createTerminal = useCallback(
    (input: { cloudAgentSessionId: string; cols?: number; rows?: number }) => {
      if (organizationId) {
        return orgCreateRef.current({ ...input, organizationId });
      }
      return personalCreateRef.current(input);
    },
    [organizationId]
  );

  const refreshTerminalTicket = useCallback(
    (input: { cloudAgentSessionId: string; ptyId: string }) => {
      if (organizationId) {
        return orgRefreshTicketRef.current({ ...input, organizationId });
      }
      return personalRefreshTicketRef.current(input);
    },
    [organizationId]
  );

  const resizeTerminal = useCallback(
    (input: { cloudAgentSessionId: string; ptyId: string; cols: number; rows: number }) => {
      if (organizationId) {
        orgResizeRef.current({ ...input, organizationId });
        return;
      }
      personalResizeRef.current(input);
    },
    [organizationId]
  );

  const closeTerminal = useCallback(
    (input: { cloudAgentSessionId: string; ptyId: string }) => {
      if (organizationId) {
        orgCloseRef.current({ ...input, organizationId });
        return;
      }
      personalCloseRef.current(input);
    },
    [organizationId]
  );

  const reconnect = useCallback(() => {
    reconnectNowRef.current();
    // A recovery also restarts the sleeping and waking observation that a refused
    // ticket ended, so the same pane sees the next sleep or wake without a remount.
    setStatusRestartKey(key => key + 1);
  }, []);

  useEffect(() => {
    if (!active || !cloudAgentSessionId) return;

    flushDeferredOutputRef.current();
    const frame = requestAnimationFrame(() => refitRef.current());

    return () => cancelAnimationFrame(frame);
  }, [active, cloudAgentSessionId]);

  useEffect(() => {
    if (!enabled || !cloudAgentSessionId) return;

    return subscribeSandboxStatus({
      scopeId: sandboxScopeId ?? cloudAgentSessionId,
      onSnapshot: snapshot => applySandboxStatusRef.current(snapshot.status),
      onDisconnected: () => undefined,
    });
  }, [cloudAgentSessionId, enabled, sandboxScopeId, statusRestartKey]);

  useEffect(() => {
    if (!enabled || !cloudAgentSessionId) return;

    let disposed = false;
    const capturedSessionId = cloudAgentSessionId;
    intentionalCloseRef.current = false;
    const encoder = new TextEncoder();
    let mode: TerminalStreamMode = 'pending';
    let protocol = createPersistentTerminalProtocol();
    let pendingRawInput: string[] = [];
    let writing = false;
    let restoredPty: string | null = null;
    let reachedPty: string | null = null;
    let connectionReplaced = false;
    let replayTimer: ReturnType<typeof setTimeout> | undefined;
    let outputQueue: ReturnType<typeof createDeferredTerminalOutput> | null = null;

    function clearReplayDeadline() {
      clearTimeout(replayTimer);
      replayTimer = undefined;
    }

    function reportTerminalFailure(code: TerminalClientFailureCode) {
      if (reportedTerminalFailures.has(code)) return;
      reportedTerminalFailures.add(code);
      reportFailureRef.current({ code });
    }

    function updateStatus(next: TerminalStatus, text: string) {
      if (disposed) return;
      setStatus(next);
      setStatusText(text);
    }

    updateStatus('connecting', 'Connecting terminal');

    function setPtyId(ptyId: string | null) {
      ptyIdRef.current = ptyId;
      onPtyIdChangeRef.current?.(ptyId);
    }

    function isUnreachedRestoredPty(): boolean {
      const ptyId = ptyIdRef.current;
      return ptyId !== null && ptyId === restoredPty && ptyId !== reachedPty;
    }

    function canRetryConnection(): boolean {
      return !isUnreachedRestoredPty() || reconnectAttemptsRef.current < MAX_RESTORED_PTY_RETRIES;
    }

    function replaceUnreachedRestoredPty(term: Terminal, fitAddon: FitAddon) {
      restoredPty = null;
      pendingRawInput = [];
      setPtyId(null);
      reconnectAttemptsRef.current = 0;
      void createAndConnect(term, fitAddon);
    }

    function retirePty() {
      const ptyId = ptyIdRef.current;
      setPtyId(null);
      if (ptyId) closeTerminal({ cloudAgentSessionId: capturedSessionId, ptyId });
    }

    function stopInput(term: Terminal) {
      pendingRawInput = [];
      term.options.disableStdin = true;
    }

    function sendResize(cols: number, rows: number) {
      // A persistent PTY takes its size from input frames instead.
      if (mode !== 'raw') return;
      const ptyId = ptyIdRef.current;
      if (!ptyId) return;
      resizeTerminal({ cloudAgentSessionId: capturedSessionId, ptyId, cols, rows });
    }

    function sendFrame(frame: Uint8Array<ArrayBuffer>) {
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) ws.send(frame);
    }

    function writeOutput(term: Terminal, data: string | Uint8Array, suppressResponses = false) {
      if (!suppressResponses) {
        term.write(data);
        return;
      }
      // ghostty-web answers terminal queries while it writes; the PTY service already answered them.
      writing = true;
      try {
        term.write(data);
      } finally {
        writing = false;
      }
    }

    function writeTerminalOutput(
      term: Terminal,
      data: string | Uint8Array,
      suppressResponses = false
    ) {
      if (!outputQueue) {
        writeOutput(term, data, suppressResponses);
        return;
      }
      if (activeRef.current) {
        outputQueue.flush();
        writeOutput(term, data, suppressResponses);
        return;
      }
      outputQueue.write(data, suppressResponses);
    }

    function resizeTerminalEmulator(term: Terminal, cols: number, rows: number) {
      if (!outputQueue) {
        term.resize(cols, rows);
        return;
      }
      if (activeRef.current) {
        outputQueue.flush();
        term.resize(cols, rows);
        return;
      }
      outputQueue.resize(cols, rows);
    }

    function applyEffects(term: Terminal, effects: PersistentTerminalEffect[]) {
      for (const effect of effects) {
        if (effect.type === 'resize') {
          resizeTerminalEmulator(term, effect.size.cols, effect.size.rows);
        } else if (effect.type === 'write') writeTerminalOutput(term, effect.data, true);
        else if (effect.type === 'send') sendFrame(effect.frame);
        else if (effect.type === 'exited') {
          stopInput(term);
          updateStatus('exited', 'Terminal exited');
        } else {
          stopInput(term);
          reportTerminalFailure(effect.code);
          updateStatus(
            'error',
            effect.code === 'protocol_unsupported'
              ? 'Terminal service is outdated'
              : 'Terminal connection failed'
          );
        }
      }
    }

    /**
     * A raw terminal fits the emulator to the pane. A persistent PTY owns the
     * emulator size, so the pane only asks for its measured size.
     */
    function fitPane(term: Terminal, fitAddon: FitAddon) {
      if (mode !== 'persistent') {
        fitAddon.fit();
        return;
      }
      const dims = fitAddon.proposeDimensions();
      if (dims) applyEffects(term, protocol.size(dims));
    }

    function scheduleResizeFit() {
      if (!activeRef.current) return;
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = setTimeout(() => {
        resizeTimerRef.current = null;
        const term = terminalInstanceRef.current;
        const fitAddon = fitAddonRef.current;
        if (disposed || !activeRef.current || !term || !fitAddon) return;
        outputQueue?.flush();
        fitPane(term, fitAddon);
      }, RESIZE_DEBOUNCE_MS);
    }

    /** Chooses the stream mode from a connection's first message. */
    function startStream(term: Terminal, fitAddon: FitAddon, first: string | ArrayBuffer) {
      const dims = fitAddon.proposeDimensions();
      const held = pendingRawInput;
      pendingRawInput = [];
      if (isPersistentTerminalGreeting(first)) {
        mode = 'persistent';
        if (dims) applyEffects(term, protocol.size(dims));
        for (const data of held) applyEffects(term, protocol.input(encoder.encode(data)));
        return 'persistent';
      }
      mode = 'raw';
      if (dims) sendResize(dims.cols, dims.rows);
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) for (const data of held) ws.send(data);
      return 'raw';
    }

    function scheduleReconnect(term: Terminal, fitAddon: FitAddon, text: string) {
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);

      const attempt = reconnectAttemptsRef.current;
      const delay = getTerminalReconnectDelayMs(attempt);
      reconnectAttemptsRef.current = attempt + 1;
      updateStatus('reconnecting', text);
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        if (!disposed) void reconnectTerminal(term, fitAddon);
      }, delay);
    }

    function enterSleeping(term: Terminal) {
      sleepingRef.current = true;
      resumeWhenActiveRef.current = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
      reconnectAttemptsRef.current = 0;
      setPtyId(null);
      stopInput(term);
      const ws = wsRef.current;
      clearReplayDeadline();
      wsRef.current = null;
      ws?.close(1000, 'Terminal sleeping');
      updateStatus('sleeping', SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped);
    }

    function applySandboxStatus(
      term: Terminal,
      fitAddon: FitAddon,
      status: SandboxLifecycleStatus
    ) {
      if (connectionReplaced) return;
      if (status === 'sleeping') {
        enterSleeping(term);
        return;
      }

      if (status !== 'active' || !resumeWhenActiveRef.current) return;

      resumeWhenActiveRef.current = false;
      sleepingRef.current = false;
      term.options.disableStdin = false;
      reconnectAttemptsRef.current = 0;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
      void reconnectTerminal(term, fitAddon);
    }

    function connectWs(term: Terminal, fitAddon: FitAddon, wsUrl: string) {
      clearReplayDeadline();
      const ws = new WebSocket(resolveCloudAgentTerminalWsUrl(wsUrl, CLOUD_AGENT_NEXT_WS_URL));
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      mode = 'pending';
      protocol = createPersistentTerminalProtocol();

      ws.onopen = () => {
        if (disposed || wsRef.current !== ws) return;
        connectionReplaced = false;
        sleepingRef.current = false;
        resumeWhenActiveRef.current = false;
        term.options.disableStdin = false;
        updateStatus('connected', 'Connected');
      };

      ws.onmessage = event => {
        if (disposed || wsRef.current !== ws) return;
        if (mode === 'pending') {
          reconnectAttemptsRef.current = 0;
          reachedPty = ptyIdRef.current;
          if (startStream(term, fitAddon, event.data) === 'persistent') {
            replayTimer = setTimeout(() => {
              if (!disposed && wsRef.current === ws) applyEffects(term, protocol.replayTimeout());
            }, PERSISTENT_REPLAY_TIMEOUT_MS);
          }
        }
        if (mode === 'persistent') {
          if (typeof event.data === 'string') {
            applyEffects(term, protocol.message(event.data));
            if (!protocol.awaitsReplay()) clearReplayDeadline();
          } else if (protocol.acceptsOutput()) {
            writeTerminalOutput(term, new Uint8Array(event.data), true);
          }
          return;
        }
        if (isPtyControlFrame(event.data)) return;
        if (event.data instanceof ArrayBuffer) {
          writeTerminalOutput(term, new Uint8Array(event.data));
          return;
        }
        writeTerminalOutput(term, event.data);
      };

      ws.onclose = event => {
        if (disposed || wsRef.current !== ws) return;
        clearReplayDeadline();
        wsRef.current = null;
        if (sleepingRef.current) {
          updateStatus('sleeping', SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped);
          return;
        }
        if (intentionalCloseRef.current) {
          updateStatus('disconnected', 'Disconnected');
          return;
        }
        const decision = classifyTerminalSocketClose({
          code: event.code,
          reason: event.reason,
        });

        if (decision.kind === 'replaced') {
          connectionReplaced = true;
          stopInput(term);
          updateStatus('error', decision.statusText);
          return;
        }

        if (protocol.hasExited()) {
          retirePty();
          return;
        }

        if (isUnreachedRestoredPty() && decision.kind === 'exited') {
          replaceUnreachedRestoredPty(term, fitAddon);
          return;
        }

        if (decision.kind === 'retry') {
          if (canRetryConnection()) {
            scheduleReconnect(term, fitAddon, decision.statusText);
          } else {
            stopInput(term);
            updateStatus('error', 'Terminal connection failed');
          }
          return;
        }

        if (!connectionReplaced && !isUnreachedRestoredPty()) retirePty();
        stopInput(term);
        updateStatus(decision.kind === 'exited' ? 'exited' : 'error', decision.statusText);
      };

      ws.onerror = () => {
        if (!disposed && wsRef.current === ws && !protocol.hasExited()) {
          updateStatus('reconnecting', 'Connection issue');
        }
      };
    }

    async function reconnectTerminal(term: Terminal, fitAddon: FitAddon) {
      const ptyId = ptyIdRef.current;
      if (!ptyId) {
        await createAndConnect(term, fitAddon);
        return;
      }

      if (reconnectAttemptsRef.current === 0 && !sleepingRef.current) {
        if (ptyId === restoredPty && reachedPty !== ptyId) {
          updateStatus('connecting', 'Connecting terminal');
        } else {
          updateStatus('reconnecting', 'Retrying terminal');
        }
      }
      try {
        const result = await refreshTerminalTicket({
          cloudAgentSessionId: capturedSessionId,
          ptyId,
        });
        if (!disposed) connectWs(term, fitAddon, result.wsUrl);
      } catch (error) {
        if (disposed) return;
        const decision = classifyTerminalCreateError(error);
        if (decision.kind === 'sleeping') {
          enterSleeping(term);
          return;
        }
        if (decision.kind === 'retry' && canRetryConnection()) {
          scheduleReconnect(term, fitAddon, decision.statusText);
          return;
        }
        stopInput(term);
        updateStatus(
          'error',
          decision.kind === 'retry' ? 'Terminal connection failed' : decision.statusText
        );
      }
    }

    // A wake snapshot can arrive while a manual reconnect already asked for a
    // terminal. The first request owns the shell; the later one joins it.
    let createPending = false;

    async function createAndConnect(term: Terminal, fitAddon: FitAddon) {
      if (createPending) return;
      createPending = true;
      try {
        if (reconnectAttemptsRef.current === 0 && !sleepingRef.current) {
          updateStatus('connecting', 'Connecting terminal');
        }
        const dims = fitAddon.proposeDimensions();
        try {
          const result = await createTerminal({
            cloudAgentSessionId: capturedSessionId,
            cols: dims?.cols,
            rows: dims?.rows,
          });
          // The browser create always asks for a ticket; a PTY without one cannot be opened.
          if (disposed || result.wsUrl === undefined) {
            closeTerminal({ cloudAgentSessionId: capturedSessionId, ptyId: result.ptyId });
            if (!disposed) updateStatus('error', 'Terminal connection failed');
            return;
          }

          setPtyId(result.ptyId);
          connectWs(term, fitAddon, result.wsUrl);
        } catch (error) {
          if (disposed) return;
          const decision = classifyTerminalCreateError(error);
          if (decision.kind === 'sleeping') {
            enterSleeping(term);
            return;
          }
          if (decision.kind === 'retry') {
            scheduleReconnect(term, fitAddon, decision.statusText);
            return;
          }
          updateStatus('error', decision.statusText);
        }
      } finally {
        createPending = false;
      }
    }

    async function init() {
      const container = terminalRef.current;
      if (!container) return;

      let term: Terminal;
      let fitAddon: FitAddon;
      try {
        const { Ghostty, Terminal, FitAddon } = await import('ghostty-web');
        const ghostty = await loadGhostty(Ghostty);
        if (disposed) return;
        fitAddon = new FitAddon();
        term = new Terminal({
          ghostty,
          cursorBlink: true,
          fontSize: 13,
          fontFamily:
            '"JetBrains Mono", "Roboto Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          theme: {
            background: '#0a0a0a',
            foreground: '#e5e5e5',
            cursor: '#fafafa',
            selectionBackground: '#404040',
          },
          scrollback: 5000,
        });
      } catch {
        if (!disposed) reportTerminalFailure('ghostty_load_failed');
        updateStatus('error', 'Terminal failed to load');
        return;
      }

      term.loadAddon(fitAddon);
      term.open(container);
      fitAddon.fit();

      outputQueue = createDeferredTerminalOutput({
        maxBytes: MAX_DEFERRED_OUTPUT_BYTES,
        maxChunks: MAX_DEFERRED_OUTPUT_CHUNKS,
        onWrite: (data, suppressResponses) => writeOutput(term, data, suppressResponses),
        onResize: (cols, rows) => term.resize(cols, rows),
      });
      flushDeferredOutputRef.current = () => outputQueue?.flush();

      terminalInstanceRef.current = term;
      fitAddonRef.current = fitAddon;
      applySandboxStatusRef.current = status => {
        if (!disposed) applySandboxStatus(term, fitAddon, status);
      };
      refitRef.current = () => {
        if (disposed) return;
        outputQueue?.flush();
        fitPane(term, fitAddon);
        const dims = fitAddon.proposeDimensions();
        if (dims) sendResize(dims.cols, dims.rows);
      };
      reconnectNowRef.current = () => {
        if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
        reconnectAttemptsRef.current = 0;
        intentionalCloseRef.current = false;
        if (protocol.hasExited() && ptyIdRef.current) retirePty();
        const ws = wsRef.current;
        clearReplayDeadline();
        wsRef.current = null;
        ws?.close(1000, 'Terminal reconnecting');
        mode = 'pending';
        if (!sleepingRef.current) term.options.disableStdin = false;
        void reconnectTerminal(term, fitAddon);
      };

      term.onResize(({ cols, rows }) => sendResize(cols, rows));
      term.onData(data => {
        if (sleepingRef.current) return;
        if (mode === 'persistent') {
          if (!writing) applyEffects(term, protocol.input(encoder.encode(data)));
          return;
        }
        if (mode === 'pending') {
          if (pendingRawInput.length < MAX_PENDING_RAW_INPUT) pendingRawInput.push(data);
          return;
        }
        const ws = wsRef.current;
        if (ws?.readyState === WebSocket.OPEN) ws.send(data);
      });

      const observer = new ResizeObserver(scheduleResizeFit);
      observer.observe(container);
      resizeObserverRef.current = observer;

      restoredPty = restoredPtyIdRef.current ?? null;
      if (restoredPty) {
        ptyIdRef.current = restoredPty;
        await reconnectTerminal(term, fitAddon);
        return;
      }
      await createAndConnect(term, fitAddon);
    }

    void init();

    return () => {
      disposed = true;
      intentionalCloseRef.current = true;
      clearReplayDeadline();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      resizeObserverRef.current?.disconnect();
      wsRef.current?.close(1000, 'Terminal closed');
      const ptyId = ptyIdRef.current;
      if (ptyId && !connectionReplaced && !isUnreachedRestoredPty()) {
        setPtyId(null);
        closeTerminal({ cloudAgentSessionId: capturedSessionId, ptyId });
      }
      outputQueue?.clear();
      outputQueue = null;
      flushDeferredOutputRef.current = () => {};
      wsRef.current = null;
      ptyIdRef.current = null;
      terminalInstanceRef.current?.dispose();
      terminalInstanceRef.current = null;
      fitAddonRef.current = null;
      resizeObserverRef.current = null;
      reconnectNowRef.current = () => {};
      refitRef.current = () => {};
      applySandboxStatusRef.current = () => {};
      sleepingRef.current = false;
      resumeWhenActiveRef.current = false;
      updateStatus('disconnected', 'Disconnected');
    };
  }, [
    cloudAgentSessionId,
    closeTerminal,
    createTerminal,
    enabled,
    refreshTerminalTicket,
    resizeTerminal,
  ]);

  return {
    terminalRef,
    status,
    statusText,
    connected: status === 'connected',
    reconnect,
  };
}
