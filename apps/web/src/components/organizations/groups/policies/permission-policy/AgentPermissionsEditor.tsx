import { useId, useState } from 'react';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { KiloPermissionsImport } from './KiloPermissionsImport';
import { UnifiedShellRulesEditor } from './UnifiedShellRulesEditor';
import {
  applyKiloPermissionsV2,
  parseAgentPermissionsV2,
  validateAgentPermissionsV2,
  type AgentPermissionsV2Document,
} from './permission-policy-json';

export type PermissionDraft =
  | { schemaVersion: 2; view: 'rules'; document: AgentPermissionsV2Document }
  | { schemaVersion: 2; view: 'json'; text: string; document: AgentPermissionsV2Document };

export function validatePermissionDraft(draft: PermissionDraft) {
  return draft.view === 'json'
    ? parseAgentPermissionsV2(draft.text)
    : validateAgentPermissionsV2(draft.document);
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
