import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, Upload } from 'lucide-react';
import { MAX_AUTHORED_POLICY_JSON_BYTES } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.schema';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { KiloPermissionsImport } from './KiloPermissionsImport';
import { McpCustomToolsEditor } from './McpCustomToolsEditor';
import { PermissionPolicyGuidance } from './PermissionPolicyGuidance';
import { PermissionRulesEditor } from './PermissionRulesEditor';
import {
  applyKiloPermissionsV2,
  parseAgentPermissionsV2,
  validateAgentPermissionsV2,
  type AgentPermissionsV2Document,
} from './permission-policy-json';

const editorTabClassName =
  'border border-transparent transition-none data-[state=active]:border-border';

const VisualTabPane = memo(
  function VisualTabPane({ children }: { active: boolean; children: ReactNode }) {
    return <>{children}</>;
  },
  (previous, next) => !previous.active && !next.active
);

const sampleAgentPermissions = {
  unrestricted_mode: 'deny',
  tools: {
    browser_open: 'allow',
    task: 'ask',
    websearch: 'deny',
    bash: 'ask',
    read: {
      fallback: 'ask',
      rules: [
        { pattern: '*', action: 'deny' },
        { pattern: 'src/**', action: 'allow' },
        { pattern: 'src/secrets/**', action: 'deny' },
      ],
    },
    edit: {
      fallback: 'deny',
      rules: [
        { pattern: 'src/**', action: 'ask' },
        { pattern: 'src/generated/**', action: 'deny' },
      ],
    },
    external_directory: {
      fallback: 'deny',
      rules: [{ pattern: '/tmp/*', action: 'allow' }],
    },
  },
  shell: {
    allowed_shells: ['bash', 'powershell', 'zsh'],
    fallback: 'ask',
    rules: [
      { pattern: '*', action: 'deny' },
      { pattern: 'git *', action: 'ask' },
      { pattern: 'git status*', action: 'allow' },
      { pattern: 'rm -rf *', action: 'deny' },
    ],
  },
  mcp_tools: {
    fallback: 'allow',
    rules: [
      { pattern: 'local_*', action: 'ask' },
      {
        pattern: 'github_*',
        action: 'allow',
        server: { url: 'https://mcp.example.com/*' },
      },
      {
        pattern: 'github_delete_*',
        action: 'deny',
        server: { url: 'https://mcp.example.com/*' },
      },
    ],
  },
  custom_tools: {
    fallback: 'allow',
    rules: [
      { pattern: 'lint_*', action: 'allow', source: 'plugin' },
      { pattern: 'deploy_*', action: 'ask', source: 'project' },
      { pattern: 'dangerous_*', action: 'deny' },
    ],
  },
  by_os: {
    linux: {
      shell: {
        allowed_shells: ['bash', 'zsh'],
        fallback: 'ask',
        rules: [{ pattern: 'sudo *', action: 'deny' }],
      },
    },
    macos: {
      mcp_tools: {
        fallback: 'ask',
        rules: [{ pattern: 'xcode_*', action: 'allow' }],
      },
    },
    windows: {
      shell: {
        allowed_shells: ['powershell'],
        fallback: 'deny',
        rules: [{ pattern: 'Get-*', action: 'ask' }],
      },
      custom_tools: {
        fallback: 'ask',
        rules: [{ pattern: 'windows_build_*', action: 'allow', source: 'project' }],
      },
    },
  },
} satisfies AgentPermissionsV2Document;

const sampleAgentPermissionsJson = JSON.stringify(sampleAgentPermissions, null, 2);

function JsonEditorActions({
  draft,
  disabled,
  onUpload,
  onError,
}: {
  draft: Extract<PermissionDraft, { view: 'json' }>;
  disabled: boolean;
  onUpload: (text: string) => void;
  onError: (error: string | null) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const [reading, setReading] = useState(false);
  const currentDraft = useRef<PermissionDraft | null>(null);

  useLayoutEffect(() => {
    currentDraft.current = disabled ? null : draft;
    return () => {
      currentDraft.current = null;
    };
  }, [draft, disabled]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2_000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copyJson() {
    try {
      await navigator.clipboard.writeText(draft.text);
      onError(null);
      setCopied(true);
    } catch {
      setCopied(false);
      onError('Unable to copy the JSON. Select and copy it manually.');
    }
  }

  async function readJson(file: File) {
    if (file.size > MAX_AUTHORED_POLICY_JSON_BYTES) {
      onError(
        `Choose a policy JSON file no larger than ${MAX_AUTHORED_POLICY_JSON_BYTES / 1024} KiB.`
      );
      return;
    }
    setReading(true);
    onError(null);
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (currentDraft.current === draft) onError('Unable to read this JSON file.');
      return;
    } finally {
      setReading(false);
    }
    if (currentDraft.current === draft) onUpload(text);
  }

  return (
    <div className="bg-surface-raised/95 absolute top-2 right-2 z-10 flex items-center gap-1 rounded-md border border-border p-1">
      <input
        ref={fileInput}
        type="file"
        accept=".json,application/json"
        aria-label="Upload policy JSON"
        hidden
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void readJson(file);
        }}
      />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Upload policy JSON"
            disabled={disabled || reading}
            onClick={() => fileInput.current?.click()}
          >
            <Upload aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent sideOffset={5} className="z-[80]">
          Upload JSON
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={copied ? 'Policy JSON copied' : 'Copy policy JSON'}
            disabled={disabled}
            onClick={() => void copyJson()}
          >
            {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
          </Button>
        </TooltipTrigger>
        <TooltipContent sideOffset={5} className="z-[80]">
          {copied ? 'Copied' : 'Copy JSON'}
        </TooltipContent>
      </Tooltip>
      <span aria-live="polite" className="sr-only">
        {copied ? 'Policy JSON copied' : reading ? 'Reading policy JSON' : ''}
      </span>
    </div>
  );
}

function SamplePolicyDialog() {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');

  useEffect(() => {
    if (copyState !== 'copied') return;
    const timer = window.setTimeout(() => setCopyState('idle'), 2_000);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  async function copySample() {
    try {
      await navigator.clipboard.writeText(sampleAgentPermissionsJson);
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
  }

  return (
    <Dialog onOpenChange={open => !open && setCopyState('idle')}>
      <DialogTrigger asChild>
        <button
          type="button"
          className="text-primary hover:text-primary/80 focus-visible:ring-ring/50 rounded-sm font-medium underline underline-offset-4 outline-none focus-visible:ring-[3px]"
        >
          View a sample policy
        </button>
      </DialogTrigger>
      <DialogContent
        overlayClassName="z-[90]"
        className="z-[90] flex max-h-[calc(100dvh-2rem)] flex-col overflow-y-auto sm:max-w-3xl"
      >
        <DialogHeader>
          <DialogTitle>Sample Agent permissions policy</DialogTitle>
          <DialogDescription>
            This example demonstrates built-in tools, shell commands, MCP tools, custom tools, and
            OS-specific policy layers.
          </DialogDescription>
        </DialogHeader>
        <pre className="bg-surface-inset min-h-16 max-h-[60vh] overflow-auto overscroll-contain rounded-md border border-border p-4 font-mono text-xs">
          <code>{sampleAgentPermissionsJson}</code>
        </pre>
        {copyState === 'error' && (
          <p role="alert" className="type-label text-status-destructive">
            Unable to copy the sample policy. Select and copy it manually.
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => void copySample()}>
            {copyState === 'copied' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            {copyState === 'copied' ? 'Copied' : 'Copy policy JSON'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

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
  const [jsonActionError, setJsonActionError] = useState<string | null>(null);
  const [rulesTab, setRulesTab] = useState<'builtin' | 'mcp'>('builtin');
  const activeTab = draft.view === 'json' ? 'json' : rulesTab;
  const currentDocument = () => {
    const formatted = formatAgentPermissionsV2Draft(draft.document);
    if (draft.view !== 'json' || draft.text === formatted) {
      return { ok: true as const, value: draft.document };
    }
    return parseAgentPermissionsV2(draft.text);
  };

  function changeView(view: string) {
    if (view !== 'builtin' && view !== 'mcp' && view !== 'json') return;
    if (view === 'json' && draft.view === 'rules') {
      onChange({
        schemaVersion: 2,
        view: 'json',
        text: formatAgentPermissionsV2Draft(draft.document),
        document: draft.document,
      });
    } else if (view !== 'json' && draft.view === 'json') {
      const parsed = currentDocument();
      if (!parsed.ok) {
        setJsonError(parsed.error);
        return;
      }
      setJsonError(null);
      setRulesTab(view);
      onChange({ schemaVersion: 2, view: 'rules', document: parsed.value });
    } else if (view !== 'json') {
      setRulesTab(view);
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
    <Tabs value={activeTab} onValueChange={changeView} className="flex min-w-0 flex-1 flex-col">
      <div className="-mx-5 flex justify-start border-b px-5 pb-2">
        <TabsList aria-label="Permissions editor view" className="-ml-1">
          <TabsTrigger value="builtin" disabled={busy} className={editorTabClassName}>
            Built-in &amp; Shell
          </TabsTrigger>
          <TabsTrigger value="mcp" disabled={busy} className={editorTabClassName}>
            MCP &amp; Custom
          </TabsTrigger>
          <TabsTrigger value="json" disabled={busy} className={editorTabClassName}>
            JSON
          </TabsTrigger>
        </TabsList>
      </div>
      {draft.view === 'rules' && <PermissionPolicyGuidance />}
      <VisualTabPane active={activeTab === 'builtin'}>
        <TabsContent value="builtin" forceMount className="mt-4 data-[state=inactive]:hidden">
          <PermissionRulesEditor
            document={draft.document}
            disabled={busy}
            toolbarAction={
              <KiloPermissionsImport
                busy={busy}
                currentDocument={currentDocument}
                apply={applyKiloPermissionsV2}
                onApply={applyImport}
                onRawError={setJsonError}
                shellDescription="Bash patterns become one shared command list with Ask for unmatched commands. Bash, PowerShell, and zsh start enabled."
              />
            }
            onChange={document => onChange({ schemaVersion: 2, view: 'rules', document })}
          />
        </TabsContent>
      </VisualTabPane>
      <VisualTabPane active={activeTab === 'mcp'}>
        <TabsContent value="mcp" forceMount className="mt-4 data-[state=inactive]:hidden">
          <McpCustomToolsEditor
            document={draft.document}
            disabled={busy}
            onChange={document => onChange({ schemaVersion: 2, view: 'rules', document })}
          />
        </TabsContent>
      </VisualTabPane>
      <TabsContent value="json" className="mt-4 flex-1 flex-col gap-1.5 data-[state=active]:flex">
        {draft.view === 'json' && (
          <>
            <Label htmlFor={`${id}-json`}>Policy JSON</Label>
            <div className="relative flex min-h-0 flex-1">
              <Textarea
                id={`${id}-json`}
                spellCheck={false}
                rows={4}
                className="min-h-64 flex-1 resize-none overflow-auto overscroll-contain pr-20 font-mono"
                value={draft.text}
                disabled={busy}
                aria-invalid={!!jsonError}
                aria-describedby={
                  jsonError ? `${id}-json-help ${id}-json-error` : `${id}-json-help`
                }
                onChange={event => {
                  setJsonError(null);
                  setJsonActionError(null);
                  onChange({ ...draft, text: event.target.value });
                }}
              />
              <JsonEditorActions
                draft={draft}
                disabled={busy}
                onError={setJsonActionError}
                onUpload={text => {
                  const parsed = parseAgentPermissionsV2(text);
                  setJsonError(parsed.ok ? null : parsed.error);
                  setJsonActionError(null);
                  onChange({
                    ...draft,
                    text,
                    document: parsed.ok ? parsed.value : draft.document,
                  });
                }}
              />
            </div>
            <div id={`${id}-json-help`} className="type-label text-muted-foreground">
              Paste or upload raw policy JSON here. It will be validated before you save the policy
              or return to the visual editor. <SamplePolicyDialog />.
            </div>
            {jsonError && (
              <p
                id={`${id}-json-error`}
                role="alert"
                className="type-label text-status-destructive"
              >
                {jsonError}
              </p>
            )}
            {jsonActionError && (
              <p role="alert" className="type-label text-status-destructive">
                {jsonActionError}
              </p>
            )}
          </>
        )}
      </TabsContent>
    </Tabs>
  );
}
