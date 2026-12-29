/** Skills tab for the profile editor. */
'use client';

import {
  memo,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from 'react';
import { toast } from 'sonner';
import { Loader2, Plus, Sparkles, Upload, FileText, X, Pencil, ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { InlineDeleteConfirmation } from '@/components/ui/inline-delete-confirmation';
import { parseSkillsShSource } from '@kilocode/cloud-agent-profile/skills-sh';
import { useProfileMutations, type ProfileSkill } from '@/hooks/useCloudAgentProfiles';
import { useRawTRPCClient } from '@/lib/trpc/utils';
import { cn } from '@/lib/utils';
import { SKILL_NAME_PATTERN } from '@kilocode/app-shared/agent-profile';
import { extractSkillZip, MAX_COMPANION_FILES, parseSkillFrontmatter } from './skill-archive';

const SKILLS_SH_DIRECTORY_URL = 'https://skills.sh';
const SKILLS_SH_EXAMPLE = 'anthropics/skills@frontend-design';
const SKILLS_SH_SOURCE_ERROR =
  'Enter a skills.sh reference such as owner/repo@skill or https://skills.sh/owner/repo/skill.';
const SKILLS_SH_SUBMIT_ERROR = 'Could not add skill. Check the skills.sh reference and try again.';
const SKILL_IMPORT_CONCURRENCY = 4;

type Props = {
  profileId: string;
  organizationId: string | undefined;
  skills: ProfileSkill[];
  readOnly?: boolean;
};

type SkillImportTask = {
  run: () => Promise<boolean>;
  onSettled: (success: boolean) => void;
};

export function SkillsTab({ profileId, organizationId, skills, readOnly = false }: Props) {
  const [isAdding, setIsAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [dragDepth, setDragDepth] = useState(0);
  const [importing, setImporting] = useState(false);
  const trpcClient = useRawTRPCClient();
  const { deleteSkill, setSkillEnabled, invalidateProfile } = useProfileMutations({
    organizationId,
  });
  const importQueueRef = useRef<SkillImportTask[]>([]);
  const activeImportCountRef = useRef(0);
  const pendingDropCountRef = useRef(0);
  const nameGateRef = useRef<Promise<void>>(Promise.resolve());
  const takenNamesRef = useRef(new Map<string, Set<string>>());
  const isDragging = dragDepth > 0;

  const pumpImportQueue = () => {
    while (
      activeImportCountRef.current < SKILL_IMPORT_CONCURRENCY &&
      importQueueRef.current.length > 0
    ) {
      const task = importQueueRef.current.shift();
      if (!task) break;
      activeImportCountRef.current += 1;
      void (async () => {
        let success = false;
        try {
          success = await task.run();
        } catch (error) {
          console.error('Skill import failed:', error);
        } finally {
          activeImportCountRef.current -= 1;
          task.onSettled(success);
          pumpImportQueue();
        }
      })();
    }
  };
  const handleEdit = useCallback((skillId: string) => {
    setEditingId(skillId);
    setIsAdding(false);
  }, []);

  const dragHasZip = (event: DragEvent<HTMLDivElement>) =>
    Array.from(event.dataTransfer?.items ?? []).some(item => item.kind === 'file');

  const handleDrop = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragDepth(0);
    const dropped = Array.from(event.dataTransfer.files).filter(f =>
      f.name.toLowerCase().endsWith('.zip')
    );
    if (dropped.length === 0) {
      toast.error('Drop a .zip of a skill folder');
      return;
    }

    setImporting(true);
    pendingDropCountRef.current += 1;

    const dropProfileId = profileId;
    const dropOrganizationId = organizationId;
    const dropIsAdding = isAdding;
    const dropTrpcClient = trpcClient;
    const dropInvalidateProfile = invalidateProfile;

    const takenNamesKey = `${dropProfileId}\u0000${dropOrganizationId ?? ''}`;
    let takenNames = takenNamesRef.current.get(takenNamesKey);
    if (!takenNames) {
      takenNames = new Set<string>();
      takenNamesRef.current.set(takenNamesKey, takenNames);
    }
    for (const skill of skills) takenNames.add(skill.name);

    let succeeded = 0;
    let remainingFiles = dropped.length;
    let resolveFilesSettled!: () => void;
    const filesSettled = new Promise<void>(resolve => {
      resolveFilesSettled = resolve;
    });

    for (const file of dropped) {
      const previousGate = nameGateRef.current;
      let releaseGate!: () => void;
      const gate = new Promise<void>(resolve => {
        releaseGate = resolve;
      });
      nameGateRef.current = gate;
      const taskGate = previousGate;
      const taskReleaseGate = releaseGate;
      const dropTakenNames = takenNames;

      const task: SkillImportTask = {
        onSettled: success => {
          if (success) succeeded += 1;
          remainingFiles -= 1;
          if (remainingFiles === 0) resolveFilesSettled();
        },
        run: async () => {
          let gateReleased = false;
          const releaseOnce = () => {
            if (gateReleased) return;
            gateReleased = true;
            taskReleaseGate();
          };
          try {
            let extracted: Awaited<ReturnType<typeof extractSkillZip>> | null = null;
            let decodeFailed = false;
            let decodeError: unknown;
            try {
              extracted = await extractSkillZip(file);
            } catch (error) {
              decodeFailed = true;
              decodeError = error;
            }
            await taskGate;
            if (decodeFailed || !extracted) {
              toast.error(
                `${file.name}: ${decodeError instanceof Error ? decodeError.message : 'failed to import'}`
              );
              return false;
            }
            const baseSlug =
              slugifySkillName(extracted.frontmatterName) ||
              slugifySkillName(file.name.replace(/\.zip$/i, '')) ||
              'skill';
            const name = uniqueSkillName(baseSlug, dropTakenNames);
            dropTakenNames.add(name);
            releaseOnce();
            try {
              await dropTrpcClient.agentProfiles.createCustomSkill.mutate({
                profileId: dropProfileId,
                organizationId: dropOrganizationId,
                name,
                description: extracted.frontmatterDescription,
                rawMarkdown: extracted.rawMarkdown,
                files: extracted.fileCount > 0 ? extracted.files : undefined,
              });
              toast.success(`Skill "${name}" added`);
              return true;
            } catch (error) {
              toast.error(
                `${file.name}: ${error instanceof Error ? error.message : 'failed to import'}`
              );
              return false;
            }
          } finally {
            releaseOnce();
          }
        },
      };
      importQueueRef.current.push(task);
    }
    pumpImportQueue();

    try {
      await filesSettled;
      if (succeeded > 0) {
        try {
          await dropInvalidateProfile(dropProfileId, ['skills']);
        } catch (error) {
          console.error('Failed to refresh profile after skill import:', error);
        }
        if (dropIsAdding) setIsAdding(false);
      }
    } finally {
      pendingDropCountRef.current -= 1;
      if (pendingDropCountRef.current === 0) setImporting(false);
    }
  };

  return (
    <div
      className={cn(
        'relative flex min-h-full flex-col gap-2 p-4 transition-colors',
        isDragging && 'border-primary bg-primary/5 border-2 border-dashed'
      )}
      onDragEnter={event => {
        if (readOnly || !dragHasZip(event)) return;
        event.preventDefault();
        setDragDepth(d => d + 1);
      }}
      onDragLeave={() => setDragDepth(d => Math.max(0, d - 1))}
      onDragOver={event => {
        if (readOnly || !dragHasZip(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDrop={readOnly ? undefined : handleDrop}
    >
      {skills.map(skill =>
        editingId === skill.id && skill.sourceType !== 'skills-sh' ? (
          <SkillForm
            key={skill.id}
            mode="edit"
            initial={skill}
            profileId={profileId}
            organizationId={organizationId}
            onDone={() => setEditingId(null)}
          />
        ) : (
          <SkillRow
            key={skill.id}
            skill={skill}
            profileId={profileId}
            organizationId={organizationId}
            deleteSkill={deleteSkill.mutateAsync}
            setSkillEnabled={setSkillEnabled.mutateAsync}
            readOnly={readOnly}
            onEdit={handleEdit}
          />
        )
      )}

      {skills.length === 0 && !isAdding && !importing && (
        <p className="text-muted-foreground py-2 text-center text-sm">
          {readOnly
            ? 'No skills yet.'
            : 'No skills yet. Add one from skills.sh below, or drop a skill folder .zip here.'}
        </p>
      )}

      {!readOnly && <SkillsShForm profileId={profileId} organizationId={organizationId} />}

      {isAdding ? (
        <SkillForm
          mode="create"
          profileId={profileId}
          organizationId={organizationId}
          onDone={() => setIsAdding(false)}
        />
      ) : (
        !readOnly && (
          <Button
            variant="outline"
            className="h-11 w-full border-dashed"
            onClick={() => {
              setIsAdding(true);
              setEditingId(null);
            }}
            disabled={importing}
          >
            <Plus className="mr-2 h-4 w-4" />
            Add skill manually (or drop a .zip)
          </Button>
        )
      )}

      {!readOnly && (
        <p className="text-muted-foreground text-center text-xs">
          Drag and drop a skill folder{' '}
          <code className="bg-muted rounded px-1 py-0.5 font-mono">.zip</code> here to add it as a
          new skill. Up to {MAX_COMPANION_FILES} companion files per skill.
        </p>
      )}

      {/* Spacer makes the rest of the tab a drop target too. */}
      <div className="flex-1" />

      {(isDragging || importing) && (
        <div className="bg-background/80 pointer-events-none absolute inset-0 flex items-center justify-center rounded-md backdrop-blur-sm">
          <div className="text-foreground flex items-center gap-2 text-sm font-medium">
            {importing ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Importing skill…
              </>
            ) : (
              <>
                <Upload className="h-4 w-4" />
                Drop .zip to add as a new skill
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function slugifySkillName(value: string | undefined): string {
  if (!value) return '';
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

function uniqueSkillName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

const SkillRow = memo(function SkillRow({
  skill,
  profileId,
  organizationId,
  deleteSkill,
  setSkillEnabled,
  readOnly = false,
  onEdit,
}: {
  skill: ProfileSkill;
  profileId: string;
  organizationId: string | undefined;
  deleteSkill: ReturnType<typeof useProfileMutations>['deleteSkill']['mutateAsync'];
  setSkillEnabled: ReturnType<typeof useProfileMutations>['setSkillEnabled']['mutateAsync'];
  readOnly?: boolean;
  onEdit: (skillId: string) => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [toggling, setToggling] = useState(false);
  const isSkillsSh = skill.sourceType === 'skills-sh';
  const skillsShSource = isSkillsSh ? formatSkillsShSource(skill.sourceUrl) : null;

  const { fileCount, sizeKb } = useMemo(() => {
    const files = skill.files ?? {};
    const fileCount = Object.keys(files).length;
    const companionBytes = Object.values(files).reduce((sum, c) => sum + c.length, 0);
    const totalBytes = skill.rawMarkdown.length + companionBytes;
    return { fileCount, sizeKb: (totalBytes / 1024).toFixed(1) };
  }, [skill.files, skill.rawMarkdown]);

  const handleToggleEnabled = async (enabled: boolean) => {
    setToggling(true);
    try {
      await setSkillEnabled({
        profileId,
        organizationId,
        skillId: skill.id,
        enabled,
      });
    } catch (error) {
      console.error('Failed to update skill:', error);
      toast.error('Failed to update skill');
    } finally {
      setToggling(false);
    }
  };

  return (
    <div className="hover:bg-accent/50 rounded-lg border p-3 transition-colors">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles className="text-muted-foreground h-4 w-4" />
            <code className="bg-muted max-w-full truncate rounded px-2 py-0.5 font-mono text-sm">
              {skill.name}
            </code>
            <span className="text-muted-foreground text-xs uppercase tracking-wide">
              {isSkillsSh ? 'skills.sh' : skill.sourceType}
            </span>
            <span className="text-muted-foreground text-xs">
              {isSkillsSh ? 'Installed during container setup' : `${sizeKb} KB`}
            </span>
            {!isSkillsSh && fileCount > 0 && (
              <span className="text-muted-foreground text-xs">
                +{fileCount} file{fileCount === 1 ? '' : 's'}
              </span>
            )}
          </div>
          {skill.description && (
            <p className="text-muted-foreground mt-0.5 line-clamp-2 text-xs">{skill.description}</p>
          )}
          {skillsShSource && skill.sourceUrl && (
            <a
              href={skill.sourceUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="text-primary mt-1 inline-flex max-w-full items-center gap-1 text-xs hover:underline"
            >
              <ExternalLink className="h-3 w-3 shrink-0" />
              <span className="min-w-0 truncate">{skillsShSource}</span>
            </a>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <label className="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-xs">
            <span>{skill.enabled ? 'Enabled' : 'Disabled'}</span>
            <Switch
              checked={skill.enabled}
              onCheckedChange={enabled => {
                void handleToggleEnabled(enabled);
              }}
              disabled={readOnly || deleting || toggling}
              aria-label={`${skill.enabled ? 'Disable' : 'Enable'} skill ${skill.name}`}
            />
          </label>
          {!readOnly && (
            <>
              {!isSkillsSh && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7"
                  onClick={() => onEdit(skill.id)}
                  disabled={deleting || toggling}
                  aria-label={`Edit skill ${skill.name}`}
                >
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
              )}
              <InlineDeleteConfirmation
                onDelete={async () => {
                  setDeleting(true);
                  try {
                    await deleteSkill({
                      profileId,
                      organizationId,
                      skillId: skill.id,
                    });
                    toast.success(`Skill "${skill.name}" deleted`);
                  } catch (error) {
                    console.error('Failed to delete skill:', error);
                    toast.error('Failed to delete skill');
                  } finally {
                    setDeleting(false);
                  }
                }}
                isLoading={deleting}
                disabled={toggling}
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
});

function formatSkillsShSource(sourceUrl: string | null): string | null {
  if (!sourceUrl) return null;
  return sourceUrl.replace(/^https?:\/\/(www\.)?/, '');
}

export function skillsShSourceError(source: string): string | null {
  const trimmed = source.trim();
  if (!trimmed) return 'Enter a skills.sh source.';
  return parseSkillsShSource(trimmed) ? null : SKILLS_SH_SOURCE_ERROR;
}

export function skillsShSubmitError(error: unknown): string {
  if (!(error instanceof Error)) return SKILLS_SH_SUBMIT_ERROR;
  const message = error.message.trim();
  if (!message || message.startsWith('[') || message.startsWith('{')) {
    return SKILLS_SH_SUBMIT_ERROR;
  }
  return message;
}

function SkillsShForm({
  profileId,
  organizationId,
}: {
  profileId: string;
  organizationId: string | undefined;
}) {
  const { createSkillsShSkill } = useProfileMutations({ organizationId });
  const formId = useId();
  const sourceId = `${formId}-source`;
  const helpId = `${formId}-help`;
  const errorId = `${formId}-error`;
  const [source, setSource] = useState('');
  const [error, setError] = useState<string | null>(null);
  const pending = createSkillsShSkill.isPending;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = source.trim();
    const validationError = skillsShSourceError(trimmed);
    if (validationError) {
      setError(validationError);
      return;
    }

    setError(null);
    try {
      await createSkillsShSkill.mutateAsync({
        profileId,
        organizationId,
        source: trimmed,
      });
      setSource('');
      toast.success('Skill added. It will be installed during container setup.');
    } catch (submitError) {
      setError(skillsShSubmitError(submitError));
    }
  };

  return (
    <form onSubmit={handleSubmit} className="grid gap-2 rounded-lg border p-3">
      <Label htmlFor={sourceId}>Add from skills.sh</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id={sourceId}
          value={source}
          onChange={event => {
            setSource(event.target.value);
            if (error) setError(null);
          }}
          placeholder={SKILLS_SH_EXAMPLE}
          aria-describedby={error ? `${helpId} ${errorId}` : helpId}
          aria-invalid={error ? true : undefined}
          autoComplete="off"
          spellCheck={false}
          className="flex-1 font-mono"
          disabled={pending}
        />
        <Button type="submit" variant="outline" disabled={pending}>
          {pending ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Adding skill…
            </>
          ) : (
            'Add skill'
          )}
        </Button>
      </div>
      <p id={helpId} className="text-muted-foreground text-xs">
        Use <code className="bg-muted rounded px-1 py-0.5 font-mono">owner/repo@skill</code> or a
        skills.sh URL. Example:{' '}
        <code className="bg-muted rounded px-1 py-0.5 font-mono">{SKILLS_SH_EXAMPLE}</code>.{' '}
        <a
          href={SKILLS_SH_DIRECTORY_URL}
          target="_blank"
          rel="noreferrer noopener"
          className="text-primary hover:underline"
        >
          Browse skills.sh
        </a>
      </p>
      {error && (
        <p id={errorId} role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </form>
  );
}

// -------------------------------------------------------------------
// SkillForm — shared create/edit form
// -------------------------------------------------------------------

type SkillFormProps = {
  profileId: string;
  organizationId: string | undefined;
  onDone: () => void;
} & ({ mode: 'create'; initial?: undefined } | { mode: 'edit'; initial: ProfileSkill });

/**
 * Template shown in the editor when adding a new skill by hand.
 * Matches Anthropic's SKILL.md format: YAML frontmatter with `name` + `description`,
 * followed by the skill body.
 */
const NEW_SKILL_TEMPLATE = `---
name: my-skill
description: Describe when the agent should load this skill. Be specific — this is what the model reads to decide whether to use it (e.g. "Use when the user asks about X, Y, or Z.").
---

# My Skill

Instructions the agent should follow when this skill is active.

## When to use

Explain in more detail when this skill applies.

## Steps

1. First step
2. Second step
`;

/**
 * Rebuild a SKILL.md so its frontmatter matches `name` / `description`. Any
 * existing `---` block at the top is replaced; only `name` and `description`
 * keys are kept (the schema doesn't use others). If there's no frontmatter,
 * one is prepended.
 */
function writeFrontmatter(
  rawMarkdown: string,
  name: string,
  description: string | null | undefined
): string {
  const match = rawMarkdown.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/);
  const body = match ? rawMarkdown.slice(match[0].length) : rawMarkdown.replace(/^\s+/, '');
  const descLine = description ? `\ndescription: ${description}` : '';
  return `---\nname: ${name}${descLine}\n---\n\n${body}`;
}

/**
 * Initial textarea content. For new skills, a template; for existing skills,
 * the stored markdown with its frontmatter normalized to match the DB row so
 * the user always sees the `name` / `description` that will be used.
 */
function initialSkillMarkdown(props: SkillFormProps): string {
  if (props.mode === 'create') return NEW_SKILL_TEMPLATE;
  const { name, description, rawMarkdown } = props.initial;
  const parsed = parseSkillFrontmatter(rawMarkdown);
  const frontmatterMatches =
    parsed.name === name && (parsed.description ?? null) === (description ?? null);
  return frontmatterMatches ? rawMarkdown : writeFrontmatter(rawMarkdown, name, description);
}

function SkillForm(props: SkillFormProps) {
  const markdownId = useId();
  const { profileId, organizationId, onDone, mode } = props;
  const { createCustomSkill, updateSkill } = useProfileMutations({ organizationId });
  const [rawMarkdown, setRawMarkdown] = useState(() => initialSkillMarkdown(props));
  const [files, setFiles] = useState<Record<string, string>>(
    mode === 'edit' ? { ...props.initial.files } : {}
  );
  const [saving, setSaving] = useState(false);

  const fileCount = Object.keys(files).length;
  const companionBytes = Object.values(files).reduce((sum, c) => sum + c.length, 0);

  const parsed = parseSkillFrontmatter(rawMarkdown);
  const parsedNameValid = !!parsed.name && SKILL_NAME_PATTERN.test(parsed.name);

  const handleSave = async () => {
    if (!rawMarkdown.trim()) {
      toast.error('Skill content is required');
      return;
    }
    const { name: parsedName, description: parsedDescription } = parseSkillFrontmatter(rawMarkdown);
    if (!parsedName) {
      toast.error('Add a `name:` line to the frontmatter at the top of SKILL.md');
      return;
    }
    if (!SKILL_NAME_PATTERN.test(parsedName)) {
      toast.error(
        'Frontmatter `name` must be lowercase letters, digits, and dashes, starting with a letter or digit'
      );
      return;
    }
    const description = parsedDescription?.trim() || undefined;

    setSaving(true);
    try {
      if (mode === 'edit') {
        await updateSkill.mutateAsync({
          profileId,
          organizationId,
          skillId: props.initial.id,
          name: parsedName,
          description: description ?? null,
          rawMarkdown,
          files,
        });
        toast.success(`Skill "${parsedName}" updated`);
      } else {
        await createCustomSkill.mutateAsync({
          profileId,
          organizationId,
          name: parsedName,
          description,
          rawMarkdown,
          files: fileCount > 0 ? files : undefined,
        });
        toast.success(`Skill "${parsedName}" added`);
      }
      onDone();
    } catch (error) {
      console.error('Failed to save skill:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to save skill');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3 rounded-lg border border-dashed p-3">
      {mode === 'edit' && (
        <div className="text-muted-foreground text-xs uppercase tracking-wide">Editing skill</div>
      )}

      <div className="grid gap-2">
        <div className="flex items-baseline justify-between gap-2">
          <Label htmlFor={markdownId}>SKILL.md</Label>
          <span className="font-mono text-xs">
            <span className="text-muted-foreground">slug: </span>
            <code
              className={cn(
                'rounded px-1.5 py-0.5',
                parsed.name
                  ? parsedNameValid
                    ? 'bg-muted'
                    : 'bg-destructive/10 text-destructive'
                  : 'bg-destructive/10 text-destructive'
              )}
            >
              {parsed.name ?? 'missing'}
            </code>
          </span>
        </div>
        <Textarea
          id={markdownId}
          value={rawMarkdown}
          onChange={e => setRawMarkdown(e.target.value)}
          rows={14}
          className="font-mono text-xs"
          autoFocus={mode === 'create'}
          disabled={saving}
        />
        <span className="text-muted-foreground text-xs">
          SKILL.md: {(rawMarkdown.length / 1024).toFixed(1)} KB · max 100 KB
          {fileCount > 0 && (
            <>
              {' · '}
              {fileCount} companion file{fileCount === 1 ? '' : 's'} (
              {(companionBytes / 1024).toFixed(1)} KB)
            </>
          )}
        </span>
      </div>

      {fileCount > 0 && (
        <div className="space-y-1 rounded-md border p-2">
          <div className="text-muted-foreground text-xs font-medium">Companion files</div>
          {Object.entries(files).map(([path, content]) => (
            <div
              key={path}
              className="bg-muted/30 flex items-center gap-2 rounded px-2 py-1 font-mono text-xs"
            >
              <FileText className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
              <span className="flex-1 truncate">{path}</span>
              <span className="text-muted-foreground">{(content.length / 1024).toFixed(1)} KB</span>
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground cursor-pointer"
                onClick={() => {
                  const next = { ...files };
                  delete next[path];
                  setFiles(next);
                }}
                aria-label={`Remove ${path}`}
                disabled={saving}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onDone} disabled={saving}>
          Cancel
        </Button>
        <Button size="sm" onClick={handleSave} disabled={saving}>
          {saving ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : mode === 'edit' ? (
            'Save changes'
          ) : (
            'Add skill'
          )}
        </Button>
      </div>
    </div>
  );
}
