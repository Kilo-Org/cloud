'use client';

import { useMemo, useState } from 'react';
import { ExternalLink, Check } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

export type ConvertibleRepository = {
  id: number | string;
  full_name: string;
};

type ReviewMdConversionDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId?: string;
  platform: 'github' | 'gitlab';
  repositories: ConvertibleRepository[];
};

/**
 * Repository picker for the Custom Instructions -> REVIEW.md conversion (PoC).
 *
 * Each repository is started by its own same-origin form submission rather than
 * by one "go" button that opens N tabs: `window.open` only survives popup
 * blocking inside a live user gesture, and awaiting N session creations spends
 * that gesture, so a loop would open the first tab and silently lose the rest.
 * One form per repository also means a sandbox is only spent on repositories
 * the user actually pursues, and the browser sends `Origin` and
 * `Sec-Fetch-Site: same-origin` so the server can require a same-origin POST.
 */
export function ReviewMdConversionDialog({
  open,
  onOpenChange,
  organizationId,
  platform,
  repositories,
}: ReviewMdConversionDialogProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [startedIds, setStartedIds] = useState<Set<string>>(new Set());

  const sortedRepositories = useMemo(
    () => [...repositories].sort((a, b) => a.full_name.localeCompare(b.full_name)),
    [repositories]
  );

  const selectedRepositories = sortedRepositories.filter(repo => selectedIds.has(String(repo.id)));
  // Count only currently-selected repos that were started, so deselecting a started repo (or
  // selecting a new unstarted one) doesn't leave the progress text overstating "N started".
  const startedSelectedCount = selectedRepositories.filter(repo =>
    startedIds.has(String(repo.id))
  ).length;

  function toggleRepository(repositoryId: string, checked: boolean) {
    setSelectedIds(previous => {
      const next = new Set(previous);
      if (checked) next.add(repositoryId);
      else next.delete(repositoryId);
      return next;
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Convert Custom Instructions to REVIEW.md</DialogTitle>
          <DialogDescription>
            Kilo starts a cloud agent session for each repository you pick. The agent writes your
            Custom Instructions into REVIEW.md, merging with the file if one already exists, and
            opens a {platform === 'gitlab' ? 'merge request' : 'pull request'} for you to review.
          </DialogDescription>
          <p className="text-muted-foreground text-sm">
            Heads up: each repository you convert starts a billable cloud agent session that uses
            your Kilo credits, the same as any other cloud agent run.
          </p>
        </DialogHeader>

        {sortedRepositories.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            No repositories available. Select repositories in Review scope first.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="max-h-64 space-y-1 overflow-y-auto rounded-md border p-2">
              {sortedRepositories.map(repo => {
                const repositoryId = String(repo.id);
                const isSelected = selectedIds.has(repositoryId);
                const isStarted = startedIds.has(repositoryId);

                return (
                  <div
                    key={repositoryId}
                    className="hover:bg-muted/50 flex items-center justify-between gap-3 rounded-sm px-2 py-1.5"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <Checkbox
                        id={`convert-${repositoryId}`}
                        checked={isSelected}
                        onCheckedChange={checked =>
                          toggleRepository(repositoryId, checked === true)
                        }
                      />
                      <label
                        htmlFor={`convert-${repositoryId}`}
                        className="cursor-pointer truncate text-sm"
                      >
                        {repo.full_name}
                      </label>
                    </div>

                    {isSelected && (
                      <form
                        method="post"
                        action="/cloud-agent-fork/review-md"
                        target="_blank"
                        onSubmit={() =>
                          setStartedIds(previous => new Set(previous).add(repositoryId))
                        }
                        className="shrink-0"
                      >
                        <input type="hidden" name="platform" value={platform} />
                        <input type="hidden" name="repo" value={repo.full_name} />
                        {organizationId && (
                          <input type="hidden" name="organizationId" value={organizationId} />
                        )}
                        <button
                          type="submit"
                          className="text-primary inline-flex shrink-0 items-center gap-1.5 text-sm underline-offset-2 hover:underline"
                        >
                          {isStarted ? (
                            <>
                              <Check className="size-3.5" aria-hidden="true" />
                              Started — open again
                            </>
                          ) : (
                            <>
                              <ExternalLink className="size-3.5" aria-hidden="true" />
                              Start conversion
                            </>
                          )}
                        </button>
                      </form>
                    )}
                  </div>
                );
              })}
            </div>

            <p className="text-muted-foreground text-sm">
              {selectedRepositories.length === 0
                ? 'Select one or more repositories to get a start link for each.'
                : `Start each repository from its own link — every one opens its own agent session in a new tab. ${startedSelectedCount} of ${selectedRepositories.length} started.`}
            </p>

            <p className="text-muted-foreground text-sm">
              Your Custom Instructions stay in this config until you clear them yourself. Once a
              pull request is merged, delete the text above and save so reviews stop applying it
              twice.
            </p>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
