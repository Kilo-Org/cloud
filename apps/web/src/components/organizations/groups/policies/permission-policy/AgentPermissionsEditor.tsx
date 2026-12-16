import { useEffect, useId, useRef, useState } from 'react';
import { ChevronRight, ClipboardPaste, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { McpCustomToolsEditor } from './McpCustomToolsEditor';
import { PermissionRulesEditor } from './PermissionRulesEditor';
import {
  applyKiloPermissions,
  MAX_KILO_CONFIG_BYTES,
  parseAgentPermissions,
  parseAgentPermissionsV2,
  parseKiloPermissions,
  permissionScopeLabels,
  permissionScopes,
  validateAgentPermissions,
  type AgentPermissionsDocument,
  type AgentPermissionsV2Document,
  type PermissionDraftMetadata,
  type PermissionScope,
} from './permission-policy-json';

type V1PermissionDraft =
  | { schemaVersion: 1; view: 'rules'; document: AgentPermissionsDocument }
  | { schemaVersion: 1; view: 'json'; text: string; document: AgentPermissionsDocument };
type V2PermissionDraft =
  | { schemaVersion: 2; view: 'rules'; document: AgentPermissionsV2Document }
  | {
      schemaVersion: 2;
      view: 'json';
      text: string;
      document: AgentPermissionsV2Document;
    };
export type PermissionDraft = V1PermissionDraft | V2PermissionDraft;

export function formatAgentPermissionsV2Draft(document: AgentPermissionsV2Document) {
  const compact = JSON.stringify(document);
  const formatted = JSON.stringify(document, null, 2);
  return parseAgentPermissionsV2(formatted).ok ? formatted : compact;
}

export function validatePermissionDraft(
  draft: V1PermissionDraft
): ReturnType<typeof parseAgentPermissions>;
export function validatePermissionDraft(
  draft: V2PermissionDraft
): ReturnType<typeof parseAgentPermissionsV2>;
export function validatePermissionDraft(draft: PermissionDraft) {
  if (draft.schemaVersion === 2) {
    return parseAgentPermissionsV2(
      draft.view === 'json' ? draft.text : JSON.stringify(draft.document)
    );
  }
  return draft.view === 'json'
    ? parseAgentPermissions(draft.text)
    : validateAgentPermissions(draft.document);
}

export function AgentPermissionsEditor({
  draft,
  busy,
  onChange,
}: {
  draft: PermissionDraft;
  busy: boolean;
  onChange: (draft: PermissionDraft) => void;
}) {
  return draft.schemaVersion === 2 ? (
    <AgentPermissionsV2Editor draft={draft} busy={busy} onChange={onChange} />
  ) : (
    <AgentPermissionsV1Editor draft={draft} busy={busy} onChange={onChange} />
  );
}

function AgentPermissionsV2Editor({
  draft,
  busy,
  onChange,
}: {
  draft: V2PermissionDraft;
  busy: boolean;
  onChange: (draft: V2PermissionDraft) => void;
}) {
  const id = useId();
  const [jsonError, setJsonError] = useState<string | null>(null);

  function changeView(view: string) {
    if (view === 'json' && draft.view === 'rules') {
      onChange({
        schemaVersion: 2,
        view: 'json',
        text: formatAgentPermissionsV2Draft(draft.document),
        document: draft.document,
      });
    } else if (view === 'rules' && draft.view === 'json') {
      const parsed = parseAgentPermissionsV2(draft.text);
      if (!parsed.ok) {
        setJsonError(parsed.error);
        return;
      }
      setJsonError(null);
      onChange({ schemaVersion: 2, view: 'rules', document: parsed.value });
    }
  }

  return (
    <Tabs value={draft.view} onValueChange={changeView} className="flex min-w-0 flex-1 flex-col">
      <div className="-mx-5 border-b px-5 pb-2">
        <TabsList aria-label="Permissions editor view">
          <TabsTrigger value="rules" disabled={busy}>
            Rules
          </TabsTrigger>
          <TabsTrigger value="json" disabled={busy}>
            Raw JSON
          </TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value="rules" forceMount className="mt-4 data-[state=inactive]:hidden">
        <McpCustomToolsEditor
          document={draft.document}
          disabled={busy}
          onChange={document => onChange({ schemaVersion: 2, view: 'rules', document })}
        />
      </TabsContent>
      <TabsContent value="json" className="mt-4 flex-1 flex-col gap-1.5 data-[state=active]:flex">
        {draft.view === 'json' && (
          <>
            <Label htmlFor={`${id}-json`}>Policy JSON</Label>
            <Textarea
              id={`${id}-json`}
              spellCheck={false}
              rows={12}
              className="min-h-64 flex-1 resize-none overflow-auto overscroll-contain font-mono"
              value={draft.text}
              disabled={busy}
              aria-invalid={!!jsonError}
              aria-describedby={jsonError ? `${id}-json-help ${id}-json-error` : `${id}-json-help`}
              onChange={event => {
                setJsonError(null);
                onChange({ ...draft, text: event.target.value });
              }}
            />
            <p id={`${id}-json-help`} className="type-label text-muted-foreground">
              Use strict schema v2 JSON. Top-level rules apply to every OS. Use <code>by_os</code>{' '}
              for OS-specific rules. Do not include the policy name, kind, or schema version.
            </p>
            {jsonError && (
              <p
                id={`${id}-json-error`}
                role="alert"
                className="type-label text-status-destructive"
              >
                {jsonError}
              </p>
            )}
          </>
        )}
      </TabsContent>
    </Tabs>
  );
}

function AgentPermissionsV1Editor({
  draft,
  busy,
  onChange,
}: {
  draft: V1PermissionDraft;
  busy: boolean;
  onChange: (draft: V1PermissionDraft) => void;
}) {
  const id = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const importReviewHeading = useRef<HTMLHeadingElement>(null);
  const focusReviewOnPasteClose = useRef(false);
  const [metadata] = useState<PermissionDraftMetadata>(() => ({
    ruleIdentities: new WeakMap(),
    implicitShellProfiles: new WeakMap(),
  }));
  const [filter, setFilter] = useState<PermissionScope>('all');
  const [importScope, setImportScope] = useState<PermissionScope>('all');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [importPickerOpen, setImportPickerOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [pending, setPending] = useState<{
    name: string;
    rules: Extract<ReturnType<typeof parseKiloPermissions>, { ok: true }>['value'];
  } | null>(null);

  useEffect(() => {
    if (pending && !focusReviewOnPasteClose.current) importReviewHeading.current?.focus();
  }, [pending]);

  function changeView(view: string) {
    if (view === 'json' && draft.view === 'rules') {
      onChange({ ...draft, view: 'json', text: JSON.stringify(draft.document, null, 2) });
    } else if (view === 'rules' && draft.view === 'json') {
      if (draft.text === JSON.stringify(draft.document, null, 2)) {
        setJsonError(null);
        onChange({ schemaVersion: 1, view: 'rules', document: draft.document });
        return;
      }
      const parsed = parseAgentPermissions(draft.text, draft.document, metadata);
      if (!parsed.ok) {
        setJsonError(parsed.error);
        return;
      }
      setJsonError(null);
      onChange({ schemaVersion: 1, view: 'rules', document: parsed.value });
    }
  }

  async function readImport(file: File) {
    setPending(null);
    setImportStatus(null);
    setImportError(null);
    if (file.size > MAX_KILO_CONFIG_BYTES) {
      setImportError('Choose a Kilo configuration file under 256 KB.');
      return;
    }
    setReading(true);
    try {
      const error = stageImport(await file.text(), file.name);
      if (error) setImportError(error);
    } catch {
      setImportError('Unable to read this file. Choose a valid Kilo JSON or JSONC configuration.');
    } finally {
      setReading(false);
    }
  }

  function stageImport(text: string, name: string): string | null {
    const parsed = parseKiloPermissions(text);
    if (!parsed.ok) return parsed.error;
    setPending({ name, rules: parsed.value });
    setImportStatus(null);
    setImportError(null);
    return null;
  }

  function changePasteOpen(open: boolean) {
    setPasteOpen(open);
    if (!open) {
      setPasteText('');
      setPasteError(null);
    }
  }

  function applyImport(mode: 'add' | 'replace') {
    if (!pending) return;
    const current =
      draft.view === 'json' && draft.text !== JSON.stringify(draft.document, null, 2)
        ? parseAgentPermissions(draft.text, draft.document, metadata)
        : { ok: true as const, value: draft.document };
    if (!current.ok) {
      setImportError('Fix the current policy in Raw JSON before importing.');
      setJsonError(current.error);
      return;
    }
    const result = applyKiloPermissions(current.value, importScope, pending.rules, mode);
    if (!result.ok) {
      setImportError(result.error);
      return;
    }
    onChange(
      draft.view === 'json'
        ? {
            schemaVersion: 1,
            view: 'json',
            document: result.value,
            text: JSON.stringify(result.value, null, 2),
          }
        : { schemaVersion: 1, view: 'rules', document: result.value }
    );
    setPending(null);
    setImportError(null);
    setJsonError(null);
    setImportStatus(
      `Imported into ${permissionScopeLabels[importScope]}. Review the draft before saving.`
    );
    importButton.current?.focus();
  }

  return (
    <Tabs value={draft.view} onValueChange={changeView} className="flex min-w-0 flex-1 flex-col">
      <div className="-mx-5 flex flex-wrap items-center justify-between gap-2 border-b px-5 pb-2">
        <TabsList aria-label="Permissions editor view">
          <TabsTrigger value="rules" disabled={busy}>
            Rules
          </TabsTrigger>
          <TabsTrigger value="json" disabled={busy}>
            Raw JSON
          </TabsTrigger>
        </TabsList>
        <input
          type="file"
          ref={fileInput}
          aria-label="Kilo configuration file"
          accept=".json,.jsonc,application/json"
          hidden
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void readImport(file);
          }}
        />
        <Popover open={importPickerOpen} onOpenChange={setImportPickerOpen}>
          <PopoverTrigger asChild>
            <Button
              ref={importButton}
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || reading}
            >
              <Upload aria-hidden="true" />
              {reading ? 'Reading file...' : 'Import permissions'}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            aria-label="Import permissions options"
            className="z-[70] p-1"
            onCloseAutoFocus={event => {
              if (pasteOpen || document.activeElement === importReviewHeading.current) {
                event.preventDefault();
              }
            }}
          >
            {[
              {
                label: 'Paste from clipboard',
                description: 'Paste a Kilo JSON or JSONC configuration.',
                Icon: ClipboardPaste,
                select: () => changePasteOpen(true),
              },
              {
                label: 'Upload file',
                description: 'Choose a Kilo JSON or JSONC file.',
                Icon: Upload,
                select: () => fileInput.current?.click(),
              },
            ].map(({ label, description, Icon, select }) => (
              <button
                key={label}
                type="button"
                className="hover:bg-surface-hover focus-visible:bg-surface-hover flex w-full cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-left"
                onClick={() => {
                  setImportPickerOpen(false);
                  select();
                }}
              >
                <Icon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="type-body block font-medium">{label}</span>
                  <span className="type-label text-muted-foreground block">{description}</span>
                </span>
                <ChevronRight
                  aria-hidden="true"
                  className="text-muted-foreground size-4 shrink-0"
                />
              </button>
            ))}
          </PopoverContent>
        </Popover>
      </div>
      <Dialog open={pasteOpen} onOpenChange={changePasteOpen}>
        <DialogContent
          className="z-[71]"
          overlayClassName="z-[70]"
          onCloseAutoFocus={event => {
            event.preventDefault();
            const target = focusReviewOnPasteClose.current ? importReviewHeading : importButton;
            focusReviewOnPasteClose.current = false;
            target.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Paste from clipboard</DialogTitle>
            <DialogDescription>
              Paste a Kilo JSON or JSONC configuration. Only its top-level permission rules will be
              imported.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={event => {
              event.preventDefault();
              if (busy || !pasteText.trim()) return;
              if (
                pasteText.length > MAX_KILO_CONFIG_BYTES ||
                new TextEncoder().encode(pasteText).byteLength > MAX_KILO_CONFIG_BYTES
              ) {
                setPasteError('Paste a Kilo configuration under 256 KB.');
                return;
              }
              const error = stageImport(pasteText, 'Pasted configuration');
              if (error) setPasteError(error);
              else {
                focusReviewOnPasteClose.current = true;
                changePasteOpen(false);
              }
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor={`${id}-paste`}>Kilo configuration</Label>
              <Textarea
                id={`${id}-paste`}
                rows={6}
                spellCheck={false}
                className="max-h-[40dvh] font-mono"
                value={pasteText}
                aria-invalid={!!pasteError}
                aria-describedby={pasteError ? `${id}-paste-error` : undefined}
                onChange={event => {
                  setPasteText(event.target.value);
                  setPasteError(null);
                }}
              />
              {pasteError && (
                <p
                  id={`${id}-paste-error`}
                  role="alert"
                  className="type-label text-status-destructive wrap-anywhere"
                >
                  {pasteError}
                </p>
              )}
            </div>
            <DialogFooter className="gap-2 sm:space-x-0">
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" disabled={busy || !pasteText.trim()}>
                Import
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {pending && (
        <section
          aria-labelledby={`${id}-import-title`}
          className="bg-muted/30 mt-3 grid gap-2 rounded-md border p-3"
        >
          <h3
            ref={importReviewHeading}
            id={`${id}-import-title`}
            tabIndex={-1}
            className="type-body rounded-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Import into {permissionScopeLabels[importScope]}
          </h3>
          <p className="type-label text-muted-foreground wrap-anywhere">
            <code>{pending.name}</code>: Add keeps existing rules and stops on conflicts. Replace
            clears the selected scope before importing. Other scopes stay unchanged.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor={`${id}-import-scope`}>Import destination</Label>
            <Select
              value={importScope}
              disabled={busy}
              onValueChange={value => {
                const scope = permissionScopes.find(scope => scope === value);
                if (scope) {
                  setImportScope(scope);
                  setImportError(null);
                }
              }}
            >
              <SelectTrigger id={`${id}-import-scope`} size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="z-[70]">
                {permissionScopes.map(scope => (
                  <SelectItem key={scope} value={scope}>
                    {permissionScopeLabels[scope]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {pending.rules.shell?.bash && (
            <p className="type-label text-muted-foreground">
              Bash patterns become a Bash profile with Ask for unmatched commands. Without a
              separate profile, PowerShell and other shells are denied in this scope.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => applyImport('add')}
            >
              Add rules
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => applyImport('replace')}
            >
              Replace rules
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setPending(null);
                setImportError(null);
                importButton.current?.focus();
              }}
            >
              Cancel import
            </Button>
          </div>
        </section>
      )}
      {importStatus && (
        <p role="status" className="type-label text-muted-foreground mt-2">
          {importStatus}
        </p>
      )}
      {importError && (
        <p role="alert" className="type-label text-status-destructive mt-2 wrap-anywhere">
          {importError}
        </p>
      )}
      <TabsContent value="rules" forceMount className="mt-4 data-[state=inactive]:hidden">
        <PermissionRulesEditor
          document={draft.document}
          filter={filter}
          onFilterChange={setFilter}
          disabled={busy}
          metadata={metadata}
          onChange={document => onChange({ schemaVersion: 1, view: 'rules', document })}
        />
      </TabsContent>
      <TabsContent value="json" className="mt-4 flex-1 flex-col gap-1.5 data-[state=active]:flex">
        {draft.view === 'json' && (
          <>
            <Label htmlFor={`${id}-json`}>Policy JSON</Label>
            <Textarea
              id={`${id}-json`}
              spellCheck={false}
              rows={4}
              className="flex-1 resize-none overflow-auto overscroll-contain font-mono"
              value={draft.text}
              disabled={busy}
              aria-invalid={!!jsonError}
              aria-describedby={jsonError ? `${id}-json-help ${id}-json-error` : `${id}-json-help`}
              onChange={event => {
                setJsonError(null);
                onChange({ ...draft, text: event.target.value });
              }}
            />
            <p id={`${id}-json-help`} className="type-label text-muted-foreground">
              Use strict JSON. Top-level rules apply to every OS. Use <code>by_os</code> for
              OS-specific rules. Do not include the policy name or kind.
            </p>
            {jsonError && (
              <p
                id={`${id}-json-error`}
                role="alert"
                className="type-label text-status-destructive"
              >
                {jsonError}
              </p>
            )}
          </>
        )}
      </TabsContent>
    </Tabs>
  );
}
