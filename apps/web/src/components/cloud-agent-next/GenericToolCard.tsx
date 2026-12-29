import { Plug, Paperclip } from 'lucide-react';
import { toSafeHttpUrl } from '@/lib/safe-http-url';
import { ToolCardShell } from './ToolCardShell';
import { ToolCodeBlock, ToolMarkdown } from './ToolOutput';
import {
  formatDuration,
  getToolArguments,
  getToolDisplayName,
  getToolInputPath,
  toolPathKeys,
} from './toolCardUtils';
import type { ToolPart } from './types';

type GenericToolCardProps = {
  toolPart: ToolPart;
};

const labelKeys = ['description', 'query', 'url', 'pattern', 'name'];

function getArgumentSummary(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  const labelEntry = labelKeys
    .map(key => [key, args[key]] as const)
    .find(entry => typeof entry[1] === 'string' && entry[1].trim().length > 0);
  const labelValue = labelEntry?.[1];
  const label = typeof labelValue === 'string' ? labelValue : undefined;
  const scalar = Object.entries(args).find(
    ([key, value]) =>
      !labelKeys.includes(key) &&
      !toolPathKeys.includes(key) &&
      ((typeof value === 'string' && value.trim().length > 0) ||
        (typeof value === 'number' && Number.isFinite(value)) ||
        typeof value === 'boolean')
  );
  return (
    [getToolInputPath(args), label, scalar ? `${scalar[0]}=${String(scalar[1])}` : undefined]
      .filter(Boolean)
      .join(' · ') || undefined
  );
}

export const MAX_FORMAT_JSON_CACHE_ENTRIES = 100;
export const MAX_FORMAT_JSON_CACHE_CHARS = 256 * 1024;
export const FORMAT_JSON_CACHE_TTL_MS = 60_000;

const JSON_NUMBER_TOKEN = /"(?:\\.|[^"\\])*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

type FormatJsonCacheEntry = {
  value: string | undefined;
  expiresAt: number;
  chars: number;
};

const formatJsonCache = new Map<string, FormatJsonCacheEntry>();
let formatJsonCacheChars = 0;

export function clearFormatJsonCache(): void {
  formatJsonCache.clear();
  formatJsonCacheChars = 0;
}

function deleteFormatJsonCacheEntry(key: string): void {
  const entry = formatJsonCache.get(key);
  if (!entry) return;
  formatJsonCache.delete(key);
  formatJsonCacheChars -= entry.chars;
}

function readFormatJsonCache(key: string): { hit: boolean; value: string | undefined } {
  const entry = formatJsonCache.get(key);
  if (!entry) return { hit: false, value: undefined };
  if (Date.now() >= entry.expiresAt) {
    deleteFormatJsonCacheEntry(key);
    return { hit: false, value: undefined };
  }
  // Refresh LRU position on read.
  formatJsonCache.delete(key);
  formatJsonCache.set(key, entry);
  return { hit: true, value: entry.value };
}

function writeFormatJsonCache(key: string, value: string | undefined): void {
  const chars = key.length + (value?.length ?? 0);
  if (chars > MAX_FORMAT_JSON_CACHE_CHARS) return;
  deleteFormatJsonCacheEntry(key);
  while (
    formatJsonCache.size >= MAX_FORMAT_JSON_CACHE_ENTRIES ||
    formatJsonCacheChars + chars > MAX_FORMAT_JSON_CACHE_CHARS
  ) {
    const oldestKey = formatJsonCache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteFormatJsonCacheEntry(oldestKey);
  }
  formatJsonCache.set(key, {
    value,
    expiresAt: Date.now() + FORMAT_JSON_CACHE_TTL_MS,
    chars,
  });
  formatJsonCacheChars += chars;
}

function formatJson(output: string): string | undefined {
  const cached = readFormatJsonCache(output);
  if (cached.hit) return cached.value;

  let result: string | undefined;
  try {
    const parsed: unknown = JSON.parse(output);
    for (const token of output.matchAll(JSON_NUMBER_TOKEN)) {
      const numberLiteral = token[1];
      if (numberLiteral !== undefined && JSON.stringify(Number(numberLiteral)) !== numberLiteral) {
        result = output;
        break;
      }
    }
    if (result === undefined) {
      result = JSON.stringify(parsed, null, 2);
    }
  } catch {
    result = undefined;
  }
  writeFormatJsonCache(output, result);
  return result;
}

function getDuration(state: ToolPart['state']): number | undefined {
  if (state.status === 'completed' || state.status === 'error') {
    const { start, end } = state.time;
    return end - start;
  }
  return undefined;
}

function GenericToolCardContent({ toolPart }: GenericToolCardProps) {
  const state = toolPart.state;
  const args = getToolArguments(toolPart);
  const output = state.status === 'completed' ? state.output : '';
  const hasOutput = /\S/.test(output);
  const formattedOutput = hasOutput ? formatJson(output) : undefined;
  const attachments = state.status === 'completed' ? state.attachments : undefined;

  return (
    <>
      {args && Object.keys(args).length > 0 && (
        <ToolCodeBlock content={JSON.stringify(args, null, 2)} label="Arguments" />
      )}
      {formattedOutput !== undefined ? (
        <ToolCodeBlock content={formattedOutput} label="Output" />
      ) : hasOutput ? (
        <div className="min-w-0 space-y-1">
          <div className="text-muted-foreground text-xs">Output</div>
          <ToolMarkdown content={output} />
        </div>
      ) : null}
      {attachments && attachments.length > 0 && (
        <div>
          <div className="text-muted-foreground mb-1 text-xs">Attachments:</div>
          <div className="flex flex-wrap gap-2">
            {attachments.map((file, index) => {
              const safeHref = toSafeHttpUrl(file.url);
              return safeHref ? (
                <a
                  key={file.id || index}
                  href={safeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="bg-background hover:bg-muted focus-visible:ring-ring flex min-w-0 items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors focus-visible:ring-2 focus-visible:outline-none"
                >
                  <Paperclip className="h-3 w-3 shrink-0" />
                  <span className="[overflow-wrap:anywhere]">
                    {file.filename || `File ${index + 1}`}
                  </span>
                </a>
              ) : (
                <div
                  key={file.id || index}
                  className="bg-background text-muted-foreground flex min-w-0 items-center gap-1 rounded-md px-2 py-1 text-xs"
                >
                  <Paperclip className="h-3 w-3 shrink-0" />
                  <span className="[overflow-wrap:anywhere]">
                    {file.filename || `File ${index + 1}`}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {state.status === 'completed' && !hasOutput && !attachments?.length && (
        <div className="text-muted-foreground text-xs">No output.</div>
      )}
      {state.status === 'error' && (
        <ToolCodeBlock content={state.error} label="Error" className="[&_pre]:text-destructive" />
      )}
      {state.status === 'running' && (
        <div className="text-muted-foreground text-xs">Running...</div>
      )}
      {state.status === 'pending' && (
        <div className="text-muted-foreground text-xs">Waiting...</div>
      )}
    </>
  );
}

export function GenericToolCard({ toolPart }: GenericToolCardProps) {
  const state = toolPart.state;
  const args = getToolArguments(toolPart);
  const duration = getDuration(state);

  return (
    <ToolCardShell
      icon={Plug}
      title={getToolDisplayName(toolPart)}
      subtitle={getArgumentSummary(args)}
      status={state.status}
      badge={
        duration !== undefined ? (
          <span className="text-muted-foreground shrink-0 text-xs">{formatDuration(duration)}</span>
        ) : undefined
      }
    >
      <GenericToolCardContent toolPart={toolPart} />
    </ToolCardShell>
  );
}
