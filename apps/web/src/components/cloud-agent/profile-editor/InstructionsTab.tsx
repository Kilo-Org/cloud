/** Read-only instructions tab for the profile editor. */
'use client';

import { useId, useMemo, useState } from 'react';
import { FileText } from 'lucide-react';
import type { ProfileInstruction } from '@/hooks/useCloudAgentProfiles';

type Props = {
  instructions: ProfileInstruction[];
};

// Keep small instruction sets immediately visible on tab open while bounding
// initial DOM allocation and text layout when profiles contain many or large files.
const INITIAL_EXPANDED_MAX_ROWS = 8;
const INITIAL_EXPANDED_MAX_CHARS = 16_384;
const EMPTY_SET: ReadonlySet<string> = new Set();

type ExpansionOverrides = {
  anchorId: string | null;
  bulk: 'all' | 'none' | null;
  toggledIds: ReadonlySet<string>;
};

function computeDefaultExpandedIds(
  instructions: readonly ProfileInstruction[]
): ReadonlySet<string> {
  const first = instructions[0];
  if (!first || first.content.length > INITIAL_EXPANDED_MAX_CHARS) {
    return EMPTY_SET;
  }

  const expanded = new Set<string>();
  let totalChars = 0;
  for (const instruction of instructions) {
    if (expanded.size >= INITIAL_EXPANDED_MAX_ROWS) break;
    const nextTotal = totalChars + instruction.content.length;
    if (nextTotal > INITIAL_EXPANDED_MAX_CHARS) break;
    expanded.add(instruction.id);
    totalChars = nextTotal;
  }
  return expanded;
}

function matchesProfile(
  overrides: ExpansionOverrides | null,
  instructions: readonly ProfileInstruction[]
): overrides is ExpansionOverrides {
  return (
    overrides !== null &&
    overrides.anchorId !== null &&
    instructions.some(item => item.id === overrides.anchorId)
  );
}

export function InstructionsTab({ instructions }: Props) {
  const [overrides, setOverrides] = useState<ExpansionOverrides | null>(null);
  const baseId = useId();
  const defaultExpandedIds = useMemo(() => computeDefaultExpandedIds(instructions), [instructions]);

  if (instructions.length === 0) {
    return (
      <div className="p-4">
        <p className="text-muted-foreground py-2 text-center text-sm">
          No instruction files yet. Import a local Kilo config to add them.
        </p>
      </div>
    );
  }

  const activeOverrides = matchesProfile(overrides, instructions) ? overrides : null;
  const effectiveBulk = activeOverrides?.bulk ?? null;
  const toggledIds = activeOverrides?.toggledIds ?? EMPTY_SET;

  const isRowExpanded = (id: string): boolean => {
    const baseExpanded =
      effectiveBulk === 'all'
        ? true
        : effectiveBulk === 'none'
          ? false
          : defaultExpandedIds.has(id);
    return toggledIds.has(id) ? !baseExpanded : baseExpanded;
  };

  let expandedCount = defaultExpandedIds.size;
  if (activeOverrides !== null) {
    expandedCount = 0;
    for (const instruction of instructions) {
      if (isRowExpanded(instruction.id)) expandedCount += 1;
    }
  }

  const showBulkControls = instructions.length > 1 && defaultExpandedIds.size < instructions.length;
  const allExpanded = expandedCount === instructions.length;

  const toggleRow = (id: string) => {
    setOverrides(previous => {
      const sameProfile = matchesProfile(previous, instructions);
      const nextToggled = new Set(sameProfile ? previous.toggledIds : undefined);
      if (nextToggled.has(id)) nextToggled.delete(id);
      else nextToggled.add(id);
      return {
        anchorId: sameProfile ? previous.anchorId : (instructions[0]?.id ?? null),
        bulk: sameProfile ? previous.bulk : null,
        toggledIds: nextToggled,
      };
    });
  };

  const toggleAll = () => {
    setOverrides({
      anchorId: instructions[0]?.id ?? null,
      bulk: allExpanded ? 'none' : 'all',
      toggledIds: EMPTY_SET,
    });
  };

  return (
    <div className="space-y-2 p-4">
      {showBulkControls && (
        <div className="flex items-center justify-between gap-2 pb-1">
          <span className="text-muted-foreground text-xs tabular-nums">
            {expandedCount} of {instructions.length} file bodies shown
          </span>
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded px-1.5 py-0.5 text-xs focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11"
            onClick={toggleAll}
          >
            {allExpanded ? 'Collapse all' : 'Expand all'}
          </button>
        </div>
      )}
      {instructions.map((instruction, index) => {
        const expanded = isRowExpanded(instruction.id);
        const contentId = expanded ? `${baseId}-${index}` : undefined;
        return (
          <div key={instruction.id} className="rounded-lg border p-3">
            <div className="flex flex-wrap items-center gap-2">
              <FileText className="text-muted-foreground h-4 w-4" />
              <code className="bg-muted rounded px-2 py-0.5 font-mono text-sm">
                {instruction.name}.md
              </code>
              {!instruction.enabled && (
                <span className="text-muted-foreground text-xs uppercase tracking-wide">
                  Disabled
                </span>
              )}
              <span className="text-muted-foreground text-xs tabular-nums">
                {(instruction.content.length / 1024).toFixed(1)} KB
              </span>
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground focus-visible:ring-ring ml-auto rounded px-1.5 py-0.5 text-xs focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11"
                aria-expanded={expanded}
                aria-controls={contentId}
                aria-label={`${expanded ? 'Hide' : 'Show'} content for ${instruction.name}.md`}
                onClick={() => toggleRow(instruction.id)}
              >
                {expanded ? 'Hide content' : 'Show content'}
              </button>
            </div>
            <p className="text-muted-foreground mt-1 text-xs">
              Applied to every session that uses this profile as{' '}
              <code className="font-mono">.kilocode/rules/{instruction.name}.md</code>.
            </p>
            {expanded && (
              <pre
                id={contentId}
                className="bg-muted/30 mt-2 max-h-64 overflow-auto rounded-md border p-2 font-mono text-xs break-words whitespace-pre-wrap"
              >
                {instruction.content}
              </pre>
            )}
          </div>
        );
      })}
    </div>
  );
}
