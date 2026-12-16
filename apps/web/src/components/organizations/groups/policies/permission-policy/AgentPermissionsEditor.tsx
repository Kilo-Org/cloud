import { useId, useState } from 'react';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { KiloPermissionsImport } from './KiloPermissionsImport';
import { PermissionRulesEditor } from './PermissionRulesEditor';
import { UnifiedShellRulesEditor } from './UnifiedShellRulesEditor';
import {
  applyKiloPermissions,
  applyKiloPermissionsV2,
  parseAgentPermissions,
  parseAgentPermissionsV2,
  validateAgentPermissions,
  validateAgentPermissionsV2,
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
  | { schemaVersion: 2; view: 'json'; text: string; document: AgentPermissionsV2Document };
export type PermissionDraft = V1PermissionDraft | V2PermissionDraft;

export function validatePermissionDraft(
  draft: V1PermissionDraft
): ReturnType<typeof parseAgentPermissions>;
export function validatePermissionDraft(
  draft: V2PermissionDraft
): ReturnType<typeof parseAgentPermissionsV2>;
export function validatePermissionDraft(draft: PermissionDraft) {
  if (draft.schemaVersion === 2) {
    return draft.view === 'json'
      ? parseAgentPermissionsV2(draft.text)
      : validateAgentPermissionsV2(draft.document);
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

  function currentDocument() {
    return draft.view === 'json' && draft.text !== JSON.stringify(draft.document, null, 2)
      ? parseAgentPermissionsV2(draft.text)
      : ({ ok: true, value: draft.document } as const);
  }

  function changeView(view: string) {
    if (view === 'json' && draft.view === 'rules') {
      onChange({ ...draft, view: 'json', text: JSON.stringify(draft.document, null, 2) });
    } else if (view === 'rules' && draft.view === 'json') {
      const parsed = currentDocument();
      if (!parsed.ok) {
        setJsonError(parsed.error);
        return;
      }
      setJsonError(null);
      onChange({ schemaVersion: 2, view: 'rules', document: parsed.value });
    }
  }

  function applyImport(document: AgentPermissionsV2Document) {
    onChange(
      draft.view === 'json'
        ? {
            schemaVersion: 2,
            view: 'json',
            document,
            text: JSON.stringify(document, null, 2),
          }
        : { schemaVersion: 2, view: 'rules', document }
    );
  }

  return (
    <Tabs value={draft.view} onValueChange={changeView} className="flex min-w-0 flex-1 flex-col">
      <div className="-mx-5 grid grid-cols-[auto_1fr] items-center gap-2 border-b px-5 pb-2">
        <TabsList aria-label="Permissions editor view">
          <TabsTrigger value="rules" disabled={busy}>
            Rules
          </TabsTrigger>
          <TabsTrigger value="json" disabled={busy}>
            Raw JSON
          </TabsTrigger>
        </TabsList>
        <KiloPermissionsImport
          busy={busy}
          currentDocument={currentDocument}
          apply={applyKiloPermissionsV2}
          onApply={applyImport}
          onRawError={setJsonError}
          shellDescription="Bash patterns become one shared command list with Ask for unmatched commands. Bash, PowerShell, and zsh start enabled."
        />
      </div>
      <TabsContent value="rules" forceMount className="mt-4 data-[state=inactive]:hidden">
        <UnifiedShellRulesEditor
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
              rows={4}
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
  const [metadata] = useState<PermissionDraftMetadata>(() => ({
    ruleIdentities: new WeakMap(),
    implicitShellProfiles: new WeakMap(),
  }));
  const [filter, setFilter] = useState<PermissionScope>('all');
  const [jsonError, setJsonError] = useState<string | null>(null);

  function currentDocument() {
    return draft.view === 'json' && draft.text !== JSON.stringify(draft.document, null, 2)
      ? parseAgentPermissions(draft.text, draft.document, metadata)
      : ({ ok: true, value: draft.document } as const);
  }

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

  function applyImport(document: AgentPermissionsDocument) {
    onChange(
      draft.view === 'json'
        ? {
            schemaVersion: 1,
            view: 'json',
            document,
            text: JSON.stringify(document, null, 2),
          }
        : { schemaVersion: 1, view: 'rules', document }
    );
  }

  return (
    <Tabs value={draft.view} onValueChange={changeView} className="flex min-w-0 flex-1 flex-col">
      <div className="-mx-5 grid grid-cols-[auto_1fr] items-center gap-2 border-b px-5 pb-2">
        <TabsList aria-label="Permissions editor view">
          <TabsTrigger value="rules" disabled={busy}>
            Rules
          </TabsTrigger>
          <TabsTrigger value="json" disabled={busy}>
            Raw JSON
          </TabsTrigger>
        </TabsList>
        <KiloPermissionsImport
          busy={busy}
          currentDocument={currentDocument}
          apply={applyKiloPermissions}
          onApply={applyImport}
          onRawError={setJsonError}
          shellDescription="Bash patterns become a Bash profile with Ask for unmatched commands. Without a separate profile, PowerShell and other shells are denied in this scope."
        />
      </div>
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
