'use client';

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Boxes, Check, ChevronDown, Plus } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  environmentMembers,
  type EnvironmentRepository,
  type EnvironmentSummary,
} from '@/hooks/useCloudAgentEnvironments';
import { useCloudAgentSettingsCanManage } from '@/hooks/useCloudAgentSettings';
import { environmentPickerOptions } from './environment-display';
import {
  contextSegmentClassName,
  interactiveContextSegmentClassName,
  SegmentText,
} from './session-context-segments';

const EnvironmentDialog = lazy(() =>
  import('./EnvironmentDialog').then(module => ({ default: module.EnvironmentDialog }))
);

type RepositoryEnvironmentChipProps = {
  organizationId?: string;
  repository: EnvironmentRepository | undefined;
  repositoryLabel: string;
  /** Every environment that contains the repository; undefined while unknown. */
  environments: EnvironmentSummary[] | undefined;
  /** The environment the session uses: null when none, undefined while unknown or not chosen. */
  environment: EnvironmentSummary | null | undefined;
  onChooseEnvironment: (environmentId: string) => void;
  selectedProfileId?: string | null;
  disabled?: boolean;
};

export function RepositoryEnvironmentChip({
  organizationId,
  repository,
  repositoryLabel,
  environments,
  environment,
  onChooseEnvironment,
  selectedProfileId,
  disabled = false,
}: RepositoryEnvironmentChipProps) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const chipTriggerRef = useRef<HTMLButtonElement | null>(null);
  const suppressPopoverFocusRestoreRef = useRef(false);
  const dialogWasOpenRef = useRef(false);
  const restoreChipTriggerFocus = useCallback(() => {
    const trigger = chipTriggerRef.current;
    if (trigger?.isConnected) trigger.focus();
  }, []);
  // The dialog is conditionally unmounted on close, so Radix's
  // onCloseAutoFocus may not run; restore focus when it closes too.
  useEffect(() => {
    if (dialogWasOpenRef.current && !dialogOpen) {
      suppressPopoverFocusRestoreRef.current = false;
      restoreChipTriggerFocus();
    }
    dialogWasOpenRef.current = dialogOpen;
  }, [dialogOpen, restoreChipTriggerFocus]);
  const { data: canManageData } = useCloudAgentSettingsCanManage({
    organizationId,
    enabled: Boolean(repository) && environments !== undefined,
  });
  const canManage = canManageData?.canManage ?? false;
  const memberCount = useMemo(
    () => (environment ? environmentMembers(environment).length : 0),
    [environment]
  );
  useEffect(() => {
    if (!disabled) return;
    setPickerOpen(false);
    setDialogOpen(false);
  }, [disabled]);

  if (!repository || environments === undefined) return null;
  if (environments.length === 0 && !canManage) return null;

  const label =
    environments.length > 0 ? (
      <>
        <Boxes className="size-3.5 shrink-0" aria-hidden />
        <SegmentText className={cn('max-w-48', !environment && 'text-status-warning font-medium')}>
          {environment ? environment.name : 'Choose environment'}
        </SegmentText>
        {environment && (
          <span className="shrink-0">
            <span aria-hidden>· </span>
            {memberCount} {memberCount === 1 ? 'repo' : 'repos'}
          </span>
        )}
        <ChevronDown className="size-3 shrink-0 opacity-50" aria-hidden />
      </>
    ) : (
      <>
        <Plus className="size-3.5 shrink-0" aria-hidden />
        <span>Set up environment</span>
      </>
    );

  return (
    <>
      {environments.length > 0 ? (
        <Popover open={!disabled && pickerOpen} onOpenChange={disabled ? undefined : setPickerOpen}>
          <PopoverTrigger asChild>
            <button
              ref={chipTriggerRef}
              type="button"
              disabled={disabled}
              className={cn(
                contextSegmentClassName,
                interactiveContextSegmentClassName,
                environment && 'text-foreground',
                pickerOpen && 'bg-muted/60 text-foreground',
                disabled && 'cursor-not-allowed opacity-50'
              )}
              aria-label="Choose environment"
            >
              {label}
            </button>
          </PopoverTrigger>
          <PopoverContent
            className="w-80 max-w-[calc(100vw-2rem)] p-1"
            align="start"
            onCloseAutoFocus={event => {
              if (suppressPopoverFocusRestoreRef.current) {
                suppressPopoverFocusRestoreRef.current = false;
                event.preventDefault();
              }
            }}
          >
            <EnvironmentPickerContent
              environments={environments}
              repository={repository}
              repositoryLabel={repositoryLabel}
              selectedEnvironmentId={environment?.id}
              canManage={canManage}
              onChoose={candidateId => {
                onChooseEnvironment(candidateId);
                setPickerOpen(false);
              }}
              onEdit={() => {
                suppressPopoverFocusRestoreRef.current = true;
                setPickerOpen(false);
                setDialogOpen(true);
              }}
            />
          </PopoverContent>
        </Popover>
      ) : (
        <button
          ref={chipTriggerRef}
          type="button"
          disabled={disabled}
          className={cn(
            contextSegmentClassName,
            interactiveContextSegmentClassName,
            disabled && 'cursor-not-allowed opacity-50'
          )}
          aria-label="Set up environment"
          title={`Save setup commands, environment variables, network secrets, a sandbox size, and network access for ${repositoryLabel}.`}
          onClick={() => setDialogOpen(true)}
        >
          {label}
        </button>
      )}
      {dialogOpen && (
        <Suspense fallback={null}>
          <EnvironmentDialog
            open={dialogOpen}
            onOpenChange={setDialogOpen}
            organizationId={organizationId}
            repository={repository}
            repositoryLabel={repositoryLabel}
            environmentId={environment?.id ?? null}
            selectedProfileId={selectedProfileId}
            canManage={canManage}
            onSaved={() => setDialogOpen(false)}
            onDeleted={() => setDialogOpen(false)}
          />
        </Suspense>
      )}
    </>
  );
}

type EnvironmentPickerContentProps = {
  environments: EnvironmentSummary[];
  repository: EnvironmentRepository;
  repositoryLabel: string;
  selectedEnvironmentId: string | undefined;
  canManage: boolean;
  onChoose: (environmentId: string) => void;
  onEdit: () => void;
};

function EnvironmentPickerContent({
  environments,
  repository,
  repositoryLabel,
  selectedEnvironmentId,
  canManage,
  onChoose,
  onEdit,
}: EnvironmentPickerContentProps) {
  const options = useMemo(
    () => environmentPickerOptions(environments, repository),
    [environments, repository]
  );

  return (
    <>
      <p className="text-muted-foreground truncate px-2 py-1.5 text-xs" title={repositoryLabel}>
        Environments for {repositoryLabel}
      </p>
      <ul className="max-h-72 overflow-y-auto">
        {options.map(({ environment: candidate, members, additionalMembers }) => (
          <li key={candidate.id}>
            <button
              type="button"
              className="hover:bg-accent flex w-full cursor-pointer items-start gap-2 rounded-sm px-2 py-1.5 text-left text-xs"
              aria-pressed={candidate.id === selectedEnvironmentId}
              onClick={() => onChoose(candidate.id)}
            >
              <Check
                className={cn(
                  'mt-0.5 size-3 shrink-0',
                  candidate.id !== selectedEnvironmentId && 'invisible'
                )}
                aria-hidden
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-medium">{candidate.name}</span>
                  <span className="text-muted-foreground shrink-0 text-[10px]">
                    {members.length} {members.length === 1 ? 'repo' : 'repos'}
                  </span>
                </span>
                {additionalMembers.length > 0 && (
                  <span className="mt-1 block space-y-1 border-l pl-2">
                    {additionalMembers.map(member => (
                      <span
                        key={`${member.platform}:${member.repoFullName}`}
                        className="text-muted-foreground flex items-center gap-2"
                      >
                        <span className="min-w-0 flex-1 truncate" title={member.repoFullName}>
                          {member.repoFullName}
                        </span>
                      </span>
                    ))}
                  </span>
                )}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {selectedEnvironmentId && (
        <button
          type="button"
          className="hover:bg-accent text-muted-foreground mt-1 w-full cursor-pointer rounded-sm border-t px-2 py-1.5 text-left text-xs"
          onClick={onEdit}
        >
          {canManage ? 'Edit environment' : 'View environment'}
        </button>
      )}
    </>
  );
}
