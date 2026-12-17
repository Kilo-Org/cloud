import { useId, useState } from 'react';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { KiloPermissionsImport } from './KiloPermissionsImport';
import { McpCustomToolsEditor } from './McpCustomToolsEditor';
import { PermissionRulesEditor } from './PermissionRulesEditor';
import {
  applyKiloPermissionsV2,
  parseAgentPermissionsV2,
  validateAgentPermissionsV2,
  type AgentPermissionsV2Document,
} from './permission-policy-json';

export type PermissionDraft =
  | { schemaVersion: 2; view: 'rules'; document: AgentPermissionsV2Document }
  | {
      schemaVersion: 2;
      view: 'json';
      text: string;
      document: AgentPermissionsV2Document;
    };

export function formatAgentPermissionsV2Draft(document: AgentPermissionsV2Document) {
  const compact = JSON.stringify(document);
  const formatted = JSON.stringify(document, null, 2);
  return parseAgentPermissionsV2(formatted).ok ? formatted : compact;
}

export function validatePermissionDraft(draft: PermissionDraft) {
  if (draft.view === 'json') return parseAgentPermissionsV2(draft.text);
  return validateAgentPermissionsV2(draft.document);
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
  const currentDocument = () => {
    const formatted = formatAgentPermissionsV2Draft(draft.document);
    if (draft.view !== 'json' || draft.text === formatted) {
      return { ok: true as const, value: draft.document };
    }
    return parseAgentPermissionsV2(draft.text);
  };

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

  function applyImport(document: AgentPermissionsV2Document) {
    onChange(
      draft.view === 'json'
        ? {
            schemaVersion: 2,
            view: 'json',
            document,
            text: formatAgentPermissionsV2Draft(document),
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
        <div className="grid gap-6">
          <PermissionRulesEditor
            document={draft.document}
            disabled={busy}
            onChange={document => onChange({ schemaVersion: 2, view: 'rules', document })}
          />
          <McpCustomToolsEditor
            document={draft.document}
            disabled={busy}
            onChange={document => onChange({ schemaVersion: 2, view: 'rules', document })}
          />
        </div>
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
