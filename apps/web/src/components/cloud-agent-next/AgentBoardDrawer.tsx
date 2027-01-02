'use client';

import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ArrowRight, Bot, MessagesSquare } from 'lucide-react';
import type { KiloSessionId } from '@kilocode/cloud-agent-sdk';
import type { AgentBoardState } from '@kilocode/cloud-agent-sdk/agent-board';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { toSafeHttpUrl } from '@/lib/safe-http-url';
import { cn } from '@/lib/utils';
import { useManager } from './CloudAgentProvider';
import type { OpenChildSession } from './ChildSessionSection';
import {
  AGENT_AVATAR_COLOR_CLASSES,
  AGENT_AVATAR_GRID,
  AGENT_AVATAR_GRID_SIZE,
  projectAgentBoard,
  type AgentBoardParticipant,
  type AgentBoardRow,
} from './agent-board';

function markdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  if (!href) return <>{children}</>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}
/** Agent-authored images must not make the viewer's browser fetch a remote URL. */
function markdownImage({ alt }: { alt?: string }) {
  return <>{alt || 'Image'}</>;
}
const markdownComponents = { a: markdownLink, img: markdownImage };
const remarkPlugins = [remarkGfm];
const PREVIEW_BODY_LIMIT = 2000;
const PREVIEW_REFERENCE_BUDGET = 512;
const PREVIEW_CLOSURE_ALLOWANCE = 32;
const MAX_PREVIEW_LOOKAHEAD = 100_000;
const PREVIEW_SCAN_BUDGET = 250_000;
const PREVIEW_LINK_URL = 'https://example.invalid/preview';

type ScanBudget = { remaining: number };

function spendScan(budget: ScanBudget, amount = 1) {
  if (amount > budget.remaining) {
    budget.remaining = 0;
    return false;
  }
  budget.remaining -= amount;
  return true;
}

function findClosingBackticks(source: string, from: number, length: number, budget: ScanBudget) {
  const limit = Math.min(source.length, from + MAX_PREVIEW_LOOKAHEAD);
  let i = from;
  while (i < limit) {
    if (!spendScan(budget)) return -1;
    const next = source[i];
    if (next !== '`') {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < limit && source[end] === '`') {
      if (!spendScan(budget)) return -1;
      end++;
    }
    if (end === limit && end < source.length && source[end] === '`') return -1;
    if (end - i === length) return i;
    i = end;
  }
  return -1;
}

function findClosingBracket(source: string, open: number, budget: ScanBudget) {
  const limit = Math.min(source.length, open + MAX_PREVIEW_LOOKAHEAD);
  let depth = 0;
  for (let i = open; i < limit; i++) {
    if (!spendScan(budget)) return -1;
    const char = source[i];
    if (char === '\\') {
      i++;
      continue;
    }
    if (char === '`') {
      let end = i + 1;
      while (end < limit && source[end] === '`') {
        if (!spendScan(budget)) return -1;
        end++;
      }
      if (end === limit && end < source.length && source[end] === '`') {
        i = end - 1;
        continue;
      }
      const close = findClosingBackticks(source, end, end - i, budget);
      if (close !== -1) i = close + (end - i) - 1;
      else i = end - 1;
      continue;
    }
    if (char === '[') depth++;
    else if (char === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingParen(source: string, open: number, budget: ScanBudget) {
  const limit = Math.min(source.length, open + MAX_PREVIEW_LOOKAHEAD);
  let depth = 1;
  let quote: string | null = null;
  let inAngle = false;
  for (let i = open + 1; i < limit; i++) {
    if (!spendScan(budget)) return -1;
    const char = source[i];
    if (char === '\\') {
      i++;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (inAngle) {
      if (char === '>') inAngle = false;
      continue;
    }
    const previous = source[i - 1];
    const spaced = previous === undefined || /\s/.test(previous);
    if (char === '<' && spaced) {
      inAngle = true;
      continue;
    }
    if ((char === '"' || char === "'") && spaced) {
      quote = char;
      continue;
    }
    if (char === '(') depth++;
    else if (char === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function normalizeReferenceLabel(label: string) {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

function appendReferenceDefinitions(preview: string, body: string) {
  const referenced = new Set<string>();
  for (const match of preview.matchAll(/\[([^\]\n]+)\]/g)) {
    const label = match[1];
    const after = (match.index ?? 0) + match[0].length;
    if (preview[after] === '(') continue;
    referenced.add(normalizeReferenceLabel(label));
  }
  if (referenced.size === 0) return preview;
  const definitions = new Map<string, string>();
  const pattern =
    /^[ \t]{0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t\r]*$/gm;
  for (const match of body.matchAll(pattern)) {
    const normalized = normalizeReferenceLabel(match[1]);
    if (!referenced.has(normalized) || definitions.has(normalized)) continue;
    const rawUrl = match[2] ?? match[3] ?? '';
    const url = rawUrl.length > 256 ? PREVIEW_LINK_URL : rawUrl;
    definitions.set(normalized, `[${match[1]}]: ${url}`);
  }
  if (definitions.size === 0) return preview;
  let suffix = '';
  for (const definition of definitions.values()) {
    const line = `${suffix.length === 0 ? '\n\n' : '\n'}${definition}`;
    if (suffix.length + line.length > PREVIEW_REFERENCE_BUDGET) break;
    suffix += line;
  }
  return preview + suffix;
}

/**
 * Builds a markdown-safe preview prefix. Oversized link destinations and
 * reference definitions are compressed instead of sliced so constructs that
 * cross the preview boundary keep rendering the same visible text.
 */
function previewBody(body: string) {
  if (body.length <= PREVIEW_BODY_LIMIT) return body;
  const budget = PREVIEW_BODY_LIMIT - PREVIEW_REFERENCE_BUDGET - PREVIEW_CLOSURE_ALLOWANCE;
  const scan: ScanBudget = { remaining: PREVIEW_SCAN_BUDGET };
  let output = '';
  const delimiters: { marker: string; run: number }[] = [];
  let i = 0;
  while (i < body.length && output.length < budget) {
    const char = body[i];
    if (char === '\\') {
      if (output.length + 2 > budget) break;
      output += body.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (scan.remaining <= 0) {
      output += char;
      i++;
      continue;
    }
    if (char === '`') {
      const runLimit = Math.min(body.length, i + MAX_PREVIEW_LOOKAHEAD);
      let runEnd = i;
      while (runEnd < runLimit && body[runEnd] === '`') {
        if (!spendScan(scan)) break;
        runEnd++;
      }
      const run = runEnd - i;
      const runTruncated = runEnd === runLimit && runEnd < body.length && body[runEnd] === '`';
      const close =
        run === 0 || runTruncated || scan.remaining <= 0
          ? -1
          : findClosingBackticks(body, runEnd, run, scan);
      if (close === -1) {
        const take = Math.min(run, budget - output.length);
        output += body.slice(i, i + take);
        i = runEnd > i ? runEnd : i + 1;
        continue;
      }
      const spanEnd = close + run;
      const span = body.slice(i, spanEnd);
      if (output.length + span.length <= budget) {
        output += span;
        i = spanEnd;
        continue;
      }
      const opener = body.slice(i, runEnd);
      const remaining = budget - output.length;
      if (remaining <= run * 2) break;
      output += opener + body.slice(runEnd, runEnd + remaining - run * 2) + opener;
      i = close;
      break;
    }
    const isImage = char === '!' && body[i + 1] === '[';
    if (char === '[' || isImage) {
      const open = isImage ? i + 1 : i;
      const labelClose = findClosingBracket(body, open, scan);
      if (labelClose !== -1) {
        const afterLabel = labelClose + 1;
        if (body[afterLabel] === '(') {
          const destinationClose = findClosingParen(body, afterLabel, scan);
          if (destinationClose !== -1) {
            const labelSource = body.slice(i, afterLabel);
            const full = labelSource + body.slice(afterLabel, destinationClose + 1);
            if (output.length + full.length <= budget) {
              output += full;
              i = destinationClose + 1;
              continue;
            }
            const marker = isImage ? '![' : '[';
            const closing = `](${PREVIEW_LINK_URL})`;
            const available = budget - output.length - marker.length - closing.length;
            const labelContent = body.slice(open + 1, labelClose);
            if (available > 0) {
              output +=
                marker + labelContent.slice(0, Math.min(available, labelContent.length)) + closing;
            }
            i = destinationClose + 1;
            if (labelContent.length > available) break;
            continue;
          }
        }
        const referenceClose =
          body[afterLabel] === '[' ? findClosingBracket(body, afterLabel, scan) : -1;
        const syntaxEnd = referenceClose === -1 ? afterLabel : referenceClose + 1;
        const syntax = body.slice(i, syntaxEnd);
        if (output.length + syntax.length <= budget) {
          output += syntax;
          i = syntaxEnd;
          continue;
        }
        const marker = isImage ? '![' : '[';
        const labelContent = body.slice(open + 1, labelClose);
        const refLabel = referenceClose === -1 ? '' : body.slice(afterLabel + 1, referenceClose);
        const available =
          budget -
          output.length -
          marker.length -
          1 -
          (refLabel.length > 0 ? refLabel.length + 2 : 0);
        if (available > 0) {
          output +=
            marker +
            labelContent.slice(0, available) +
            ']' +
            (refLabel.length > 0 ? `[${refLabel}]` : '');
        }
        i = syntaxEnd;
        break;
      }
    }
    if (char === '*' || char === '_' || char === '~') {
      const runLimit = Math.min(body.length, i + MAX_PREVIEW_LOOKAHEAD);
      let runEnd = i;
      while (runEnd < runLimit && body[runEnd] === char) {
        if (!spendScan(scan)) break;
        runEnd++;
      }
      const run = runEnd - i;
      if (run <= 3 && (char !== '~' || run === 2)) {
        const top = delimiters.at(-1);
        if (top?.marker === char && top.run === run) delimiters.pop();
        else delimiters.push({ marker: char, run });
      }
      const text = body.slice(i, runEnd);
      if (output.length + text.length > budget) {
        output += text.slice(0, Math.max(budget - output.length, 0));
        i = runEnd;
        break;
      }
      output += text;
      i = runEnd;
      continue;
    }
    output += char;
    i++;
  }
  const remainder = body.slice(i);
  const distinctTokens = new Set(delimiters.map(({ marker, run }) => marker.repeat(run)));
  const presentTokens = new Set<string>();
  for (const token of distinctTokens) {
    if (remainder.includes(token)) presentTokens.add(token);
  }
  for (let index = delimiters.length - 1; index >= 0; index--) {
    const token = delimiters[index].marker.repeat(delimiters[index].run);
    if (
      presentTokens.has(token) &&
      output.length + token.length <= budget + PREVIEW_CLOSURE_ALLOWANCE
    ) {
      output += token;
    }
  }
  return appendReferenceDefinitions(output, body);
}

function sameParticipant(a: AgentBoardParticipant, b: AgentBoardParticipant) {
  if (a === b) return true;
  if (a.kind !== b.kind || a.label !== b.label) return false;
  if (a.kind === 'main' || b.kind === 'main') return true;
  return (
    a.kind === 'agent' &&
    b.kind === 'agent' &&
    a.sessionId === b.sessionId &&
    a.color === b.color &&
    a.cells.length === b.cells.length &&
    a.cells.every((cell, index) => cell === b.cells[index])
  );
}

function sameBoardRow(a: AgentBoardRow, b: AgentBoardRow) {
  if (a === b) return true;
  if (a.id !== b.id || a.body !== b.body || a.to.label !== b.to.label) return false;
  if (!sameParticipant(a.from, b.from)) return false;
  if (a.to.participants.length !== b.to.participants.length) return false;
  return a.to.participants.every((participant, index) =>
    sameParticipant(participant, b.to.participants[index])
  );
}

const ParticipantAvatar = memo(
  function ParticipantAvatar({ participant }: { participant: AgentBoardParticipant }) {
    const lit = useMemo(
      () => (participant.kind === 'agent' ? new Set(participant.cells) : null),
      [participant]
    );
    if (participant.kind === 'main')
      return <Bot className="text-muted-foreground size-[18px] shrink-0" aria-hidden="true" />;
    return (
      <svg
        viewBox="0 0 19 19"
        aria-hidden="true"
        className={cn(
          'size-[18px] shrink-0 fill-current',
          AGENT_AVATAR_COLOR_CLASSES[participant.color]
        )}
      >
        {AGENT_AVATAR_GRID.map(cell => (
          <circle
            key={cell}
            cx={(cell % AGENT_AVATAR_GRID_SIZE) * 4 + 1.5}
            cy={Math.floor(cell / AGENT_AVATAR_GRID_SIZE) * 4 + 1.5}
            r={1.5}
            opacity={lit?.has(cell) ? 1 : 0.1}
          />
        ))}
      </svg>
    );
  },
  (previous, next) => sameParticipant(previous.participant, next.participant)
);

function ParticipantName({
  participant,
  label,
  onOpen,
}: {
  participant?: AgentBoardParticipant;
  label: string;
  onOpen: OpenChildSession;
}) {
  if (participant?.kind !== 'agent') return <span className="min-w-0 truncate">{label}</span>;
  return (
    <button
      type="button"
      className="hover:text-foreground focus-visible:ring-ring min-w-0 cursor-pointer truncate rounded-sm hover:underline focus-visible:ring-2 focus-visible:outline-none"
      title={`Open ${label} transcript`}
      onClick={() =>
        onOpen({ sessionId: participant.sessionId as KiloSessionId, description: label })
      }
    >
      {label}
    </button>
  );
}

const BoardMessage = memo(
  function BoardMessage({ row, onOpen }: { row: AgentBoardRow; onOpen: OpenChildSession }) {
    const recipient = row.to.participants.length === 1 ? row.to.participants[0] : undefined;
    return (
      <article className="flex flex-col gap-1.5 py-3.5">
        <div
          role="group"
          aria-label={`From ${row.from.label} to ${row.to.label}`}
          className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs"
        >
          <ParticipantAvatar participant={row.from} />
          <ParticipantName participant={row.from} label={row.from.label} onOpen={onOpen} />
          <ArrowRight className="size-3 shrink-0 opacity-60" aria-hidden="true" />
          <span className="flex shrink-0 items-center gap-[3px]">
            {row.to.participants.map(participant => (
              <ParticipantAvatar
                key={participant.kind === 'main' ? 'main' : participant.sessionId}
                participant={participant}
              />
            ))}
          </span>
          <ParticipantName participant={recipient} label={row.to.label} onOpen={onOpen} />
        </div>
        <div className="prose prose-sm prose-invert line-clamp-4 max-w-none break-words [&_ol]:my-1 [&_p]:my-0 [&_p+p]:mt-1 [&_pre]:my-1 [&_ul]:my-1">
          <ReactMarkdown
            remarkPlugins={remarkPlugins}
            components={markdownComponents}
            urlTransform={toSafeHttpUrl}
          >
            {previewBody(row.body)}
          </ReactMarkdown>
        </div>
      </article>
    );
  },
  (previous, next) => previous.onOpen === next.onOpen && sameBoardRow(previous.row, next.row)
);

export function AgentBoardDrawer({
  state,
  onOpenChildSession,
  portalContainer,
}: {
  state: AgentBoardState;
  onOpenChildSession: OpenChildSession;
  portalContainer?: HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  const [seenRevision, setSeenRevision] = useState<number | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const openingTranscript = useRef(false);
  const latestRevision = useRef<number | null>(null);
  const latestOnOpenChildSession = useRef(onOpenChildSession);
  latestOnOpenChildSession.current = onOpenChildSession;
  const board = state.status === 'current' ? state.board : null;
  const rowsRef = useRef<AgentBoardRow[]>([]);
  const rows = useMemo(() => {
    if (open && board) {
      rowsRef.current = projectAgentBoard(board);
    }
    return rowsRef.current;
  }, [board, open]);
  latestRevision.current = board?.revision ?? null;
  const scrollToLatest = useCallback((element: HTMLDivElement | null) => {
    if (element) element.scrollTop = element.scrollHeight;
  }, []);
  const markSeen = useCallback(() => {
    if (latestRevision.current !== null) setSeenRevision(latestRevision.current);
  }, []);
  const openTranscript = useCallback(
    (entry: Parameters<OpenChildSession>[0]) => {
      openingTranscript.current = true;
      markSeen();
      trigger.current?.focus();
      setOpen(false);
      latestOnOpenChildSession.current(entry);
    },
    [markSeen]
  );
  if (!board || board.messages.length === 0) return null;
  const unread = !open && (seenRevision === null || seenRevision < board.revision);
  const label = unread ? 'Board, new messages' : 'Board';
  return (
    <Sheet
      modal={false}
      open={open}
      onOpenChange={value => {
        if (value) openingTranscript.current = false;
        markSeen();
        setOpen(value);
      }}
    >
      <SheetTrigger asChild>
        <button
          ref={trigger}
          type="button"
          className="text-muted-foreground hover:text-foreground hover:bg-muted/40 focus-visible:ring-ring relative flex size-8 shrink-0 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:outline-none pointer-coarse:size-11"
          aria-label={label}
          title="Board"
        >
          <MessagesSquare className="size-4" aria-hidden="true" />
          {unread && (
            <span className="ring-background absolute top-1.5 right-1.5 size-2 rounded-full bg-blue-400 ring-2" />
          )}
        </button>
      </SheetTrigger>
      <SheetContent
        side="right"
        portalContainer={portalContainer}
        overlayClassName="absolute"
        dismissibleOverlay
        className="absolute inset-y-0 right-0 h-full w-full gap-0 border-l p-0 sm:max-w-xl"
        onInteractOutside={event => event.preventDefault()}
        onCloseAutoFocus={event => {
          if (openingTranscript.current) event.preventDefault();
        }}
      >
        <SheetHeader className="shrink-0 border-b pr-14">
          <SheetTitle className="text-base">Board</SheetTitle>
          <SheetDescription>
            Messages between the primary agent and its background agents
          </SheetDescription>
        </SheetHeader>
        <div ref={scrollToLatest} className="min-h-0 flex-1 overflow-y-auto px-4 py-2 sm:px-6">
          {board.hasMore && (
            <p className="text-muted-foreground py-2 text-center text-xs">
              Showing the latest {rows.length} messages
            </p>
          )}
          <div className="divide-y">
            {rows.map(row => (
              <BoardMessage key={row.id} row={row} onOpen={openTranscript} />
            ))}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function SessionAgentBoard({
  onOpenChildSession,
  portalContainer,
}: {
  onOpenChildSession: OpenChildSession;
  portalContainer?: HTMLElement | null;
}) {
  const manager = useManager();
  const state = useAtomValue(manager.atoms.agentBoard);
  return (
    <AgentBoardDrawer
      key={state.status === 'current' ? state.board.ownerSessionID : 'inactive'}
      state={state}
      onOpenChildSession={onOpenChildSession}
      portalContainer={portalContainer}
    />
  );
}
