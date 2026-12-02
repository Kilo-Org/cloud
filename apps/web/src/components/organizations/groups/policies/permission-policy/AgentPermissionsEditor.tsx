import { useId, useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { PermissionRulesEditor } from './PermissionRulesEditor';
import {
  applyKiloPermissions,
  MAX_KILO_CONFIG_BYTES,
  parseAgentPermissions,
  parseKiloPermissions,
  permissionScopeLabels,
  permissionScopes,
  validateAgentPermissions,
  type AgentPermissionsDocument,
  type PermissionDraftMetadata,
  type PermissionScope,
} from './permission-policy-json';

export type PermissionDraft =
  | { view: 'rules'; document: AgentPermissionsDocument }
  | { view: 'json'; text: string; document: AgentPermissionsDocument };

export function validatePermissionDraft(draft: PermissionDraft) {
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
  const id = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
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
  const [pending, setPending] = useState<{
    name: string;
    rules: Extract<ReturnType<typeof parseKiloPermissions>, { ok: true }>['value'];
  } | null>(null);

  function changeView(view: string) {
    if (view === 'json' && draft.view === 'rules') {
      onChange({ ...draft, view: 'json', text: JSON.stringify(draft.document, null, 2) });
    } else if (view === 'rules' && draft.view === 'json') {
      if (draft.text === JSON.stringify(draft.document, null, 2)) {
        setJsonError(null);
        onChange({ view: 'rules', document: draft.document });
        return;
      }
      const parsed = parseAgentPermissions(draft.text, draft.document, metadata);
      if (!parsed.ok) {
        setJsonError(parsed.error);
        return;
      }
      setJsonError(null);
      onChange({ view: 'rules', document: parsed.value });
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
      const parsed = parseKiloPermissions(await file.text());
      if (parsed.ok) setPending({ name: file.name, rules: parsed.value });
      else setImportError(parsed.error);
    } catch {
      setImportError('Unable to read this file. Choose a valid Kilo JSON or JSONC configuration.');
    } finally {
      setReading(false);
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
        ? { view: 'json', document: result.value, text: JSON.stringify(result.value, null, 2) }
        : { view: 'rules', document: result.value }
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
        <Button
          ref={importButton}
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || reading}
          aria-expanded={!!pending}
          aria-controls={pending ? `${id}-import` : undefined}
          onClick={() => fileInput.current?.click()}
        >
          <Upload aria-hidden="true" />
          {reading ? 'Reading file...' : 'Import permissions'}
        </Button>
      </div>
      {pending && (
        <section
          id={`${id}-import`}
          aria-labelledby={`${id}-import-title`}
          className="bg-muted/30 mt-3 grid gap-2 rounded-md border p-3"
        >
          <h3 id={`${id}-import-title`} className="type-body font-medium" aria-live="polite">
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
          onChange={document => onChange({ view: 'rules', document })}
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
