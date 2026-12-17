import { useId, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  DefaultRuleRow,
  OsFilter,
  PermissionPatternRulesTable,
  PermissionTable,
  permissionActions,
  type PermissionPatternRow,
} from './PermissionPatternRulesTable';
import { PermissionSectionCard } from './PermissionSectionCard';
import { UnifiedShellRulesEditor } from './UnifiedShellRulesEditor';
import {
  getV2PermissionScope,
  permissionScopeLabels,
  permissionScopes,
  setV2PermissionScope,
  type AgentPermissionsV2Document,
  type PermissionScope,
  type V2PermissionSet,
  type V2ShellRule,
} from './permission-policy-json';

type Action = V2ShellRule['action'];
type ToolEntry = NonNullable<V2PermissionSet['tools']>[string];
type PatternTool = { key: string; label: string; description: string; noun: 'path' };
type ToolRow = { keys: string[]; label: string; description: string };

const patternTools = [
  {
    key: 'external_directory',
    label: 'External Directory',
    description: 'Access files outside the current workspace.',
    noun: 'path',
  },
  {
    key: 'read',
    label: 'Read',
    description: 'Read files that match the specified path.',
    noun: 'path',
  },
  {
    key: 'edit',
    label: 'Edit',
    description: 'Create and modify files, including patches and multi-file updates.',
    noun: 'path',
  },
] satisfies PatternTool[];

const toolRows = [
  { keys: ['glob'], label: 'Glob', description: 'Find files by a glob pattern.' },
  { keys: ['grep'], label: 'Grep', description: 'Search file contents.' },
  { keys: ['list'], label: 'List', description: 'View files and folders.' },
  { keys: ['task'], label: 'Task', description: 'Launch specialized sub-agents.' },
  { keys: ['skill'], label: 'Skill', description: 'Load predefined skills.' },
  { keys: ['lsp'], label: 'LSP', description: 'Query language servers.' },
  {
    keys: ['todoread', 'todowrite'],
    label: 'Todoread / Todowrite',
    description: 'Read and update the task list.',
  },
  { keys: ['websearch'], label: 'Websearch', description: 'Search the web.' },
  { keys: ['webfetch'], label: 'Webfetch', description: 'Retrieve content from a URL.' },
  {
    keys: ['browser_open'],
    label: 'Browser Open',
    description: 'Open a page in the Integrated Browser.',
  },
  {
    keys: ['doom_loop'],
    label: 'Doom Loop',
    description: 'Handle repeated tool calls with identical input.',
  },
] satisfies ToolRow[];

function toolDefault(entry: ToolEntry | undefined): Action | undefined {
  return typeof entry === 'string' ? entry : entry?.fallback;
}

function toolRules(entry: ToolEntry | undefined): V2ShellRule[] {
  return typeof entry === 'object' ? entry.rules : [];
}

function nextToolEntry(
  current: ToolEntry | undefined,
  rules: V2ShellRule[],
  fallback: Action | undefined
): ToolEntry | undefined {
  if (!rules.length && fallback === undefined) return undefined;
  if (!rules.length && typeof current !== 'object' && fallback !== undefined) return fallback;
  return { rules, ...(fallback === undefined ? {} : { fallback }) };
}

function withToolEntry(
  document: AgentPermissionsV2Document,
  scope: PermissionScope,
  key: string,
  entry: ToolEntry | undefined
): AgentPermissionsV2Document {
  const permissionSet = getV2PermissionScope(document, scope);
  const tools = { ...permissionSet.tools };
  if (entry === undefined) delete tools[key];
  else tools[key] = entry;
  const next = { ...permissionSet };
  if (Object.keys(tools).length) next.tools = tools;
  else delete next.tools;
  return setV2PermissionScope(document, scope, next);
}

export function PermissionRulesEditor({
  document,
  disabled,
  onChange,
}: {
  document: AgentPermissionsV2Document;
  disabled: boolean;
  onChange: (document: AgentPermissionsV2Document) => void;
}) {
  const id = useId();
  const searchInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<PermissionScope>('all');
  const [editedRule, setEditedRule] = useState<V2ShellRule | null>(null);
  const [patternOrder, setPatternOrder] = useState<Record<string, V2ShellRule[]>>({});
  const [moveError, setMoveError] = useState<string | null>(null);
  const query = search.trim().toLowerCase();
  const common = getV2PermissionScope(document, 'all');
  const scopes = permissionScopes.map(scope => ({
    scope,
    value: getV2PermissionScope(document, scope),
  }));
  const visibleScopes = scopes.filter(
    ({ scope }) => filter === 'all' || scope === 'all' || scope === filter
  );
  const matches = (...values: (string | undefined)[]) =>
    !query || values.some(value => value?.toLowerCase().includes(query));
  const exceedsToolLimit = (tools: V2PermissionSet['tools'], keys: string[]) => {
    const current = tools ?? {};
    return (
      Object.keys(current).length + keys.filter(key => !Object.hasOwn(current, key)).length > 100
    );
  };

  function updateToolDefault(scope: PermissionScope, keys: string[], fallback: Action | undefined) {
    const permissionSet = getV2PermissionScope(document, scope);
    if (fallback !== undefined && exceedsToolLimit(permissionSet.tools, keys)) {
      setMoveError(`This would exceed the permissions limit for ${permissionScopeLabels[scope]}.`);
      return;
    }
    let next = document;
    for (const key of keys) {
      const entry = getV2PermissionScope(next, scope).tools?.[key];
      next = withToolEntry(next, scope, key, nextToolEntry(entry, toolRules(entry), fallback));
    }
    setMoveError(null);
    onChange(next);
  }

  function updateToolRules(scope: PermissionScope, key: string, rules: V2ShellRule[]) {
    const permissionSet = getV2PermissionScope(document, scope);
    if (rules.length > 100 || (rules.length && exceedsToolLimit(permissionSet.tools, [key]))) {
      setMoveError(`This would exceed the permissions limit for ${permissionScopeLabels[scope]}.`);
      return;
    }
    const entry = permissionSet.tools?.[key];
    setMoveError(null);
    onChange(withToolEntry(document, scope, key, nextToolEntry(entry, rules, toolDefault(entry))));
  }

  function moveToolRule(
    key: string,
    row: PermissionPatternRow,
    destination: PermissionScope,
    destinationIndex: number
  ) {
    const sourceEntry = getV2PermissionScope(document, row.os).tools?.[key];
    const destinationSet = getV2PermissionScope(document, destination);
    const destinationEntry = destinationSet.tools?.[key];
    const sourceRules = [...toolRules(sourceEntry)];
    const [rule] = sourceRules.splice(row.index, 1);
    if (!rule) {
      setMoveError('The selected rule no longer exists.');
      return;
    }
    const destinationRules = [...toolRules(destinationEntry)];
    if (destinationRules.length >= 100 || exceedsToolLimit(destinationSet.tools, [key])) {
      setMoveError(
        `Moving this rule would exceed the permissions limit for ${permissionScopeLabels[destination]}.`
      );
      return;
    }
    destinationRules.splice(destinationIndex, 0, rule);
    let next = withToolEntry(
      document,
      row.os,
      key,
      nextToolEntry(sourceEntry, sourceRules, toolDefault(sourceEntry))
    );
    next = withToolEntry(
      next,
      destination,
      key,
      nextToolEntry(destinationEntry, destinationRules, toolDefault(destinationEntry))
    );
    setMoveError(null);
    onChange(next);
    if (filter !== 'all' && destination !== filter) {
      requestAnimationFrame(() => searchInput.current?.focus({ preventScroll: true }));
    }
  }

  function patternRows(key: string): PermissionPatternRow[] {
    return scopes.flatMap(({ scope, value }) =>
      toolRules(value.tools?.[key]).map((rule, index) => ({ rule, os: scope, index }))
    );
  }

  function renderPatternTool(tool: PatternTool) {
    const rows = patternRows(tool.key);
    const addScopeValue = getV2PermissionScope(document, filter);
    const labelMatches = matches(
      tool.key,
      tool.label,
      tool.description,
      ...visibleScopes.map(({ value }) => toolDefault(value.tools?.[tool.key]))
    );
    const matchesRule = labelMatches
      ? undefined
      : (rule: V2ShellRule) => editedRule === rule || matches(rule.pattern, rule.action);
    if (
      matchesRule &&
      !rows.some(row => (filter === 'all' || row.os === filter) && matchesRule(row.rule))
    ) {
      return null;
    }
    return (
      <PermissionSectionCard
        key={tool.key}
        title={tool.label}
        description={`${tool.description} Within each OS scope, the last matching rule wins.`}
      >
        <PermissionPatternRulesTable
          name={tool.label}
          noun={tool.noun}
          rules={rows}
          order={patternOrder[tool.key] ?? []}
          filter={filter}
          addScope={filter}
          addDisabled={exceedsToolLimit(addScopeValue.tools, [tool.key])}
          matchesRule={matchesRule}
          disabled={disabled}
          embedded
          onEdit={rule => setEditedRule(rule)}
          onOrderChange={order => setPatternOrder(current => ({ ...current, [tool.key]: order }))}
          onChange={(scope, rules) => updateToolRules(scope, tool.key, rules)}
          onMoveScope={(row, destination, index) => moveToolRule(tool.key, row, destination, index)}
        >
          {visibleScopes.map(({ scope, value }) => {
            const entry = value.tools?.[tool.key];
            const fallback = toolDefault(entry);
            if (scope !== 'all' && entry === undefined) return null;
            return (
              <DefaultRuleRow
                key={scope}
                label={`${scope === 'all' ? 'All paths (*)' : `All paths (${permissionScopeLabels[scope]})`}`}
                target={`default for ${tool.label}${scope === 'all' ? '' : ` in ${permissionScopeLabels[scope]}`}`}
                value={fallback}
                options={permissionActions}
                disabled={disabled || exceedsToolLimit(value.tools, [tool.key])}
                onChange={action => updateToolDefault(scope, [tool.key], action)}
                onReset={() => updateToolDefault(scope, [tool.key], undefined)}
              />
            );
          })}
        </PermissionPatternRulesTable>
      </PermissionSectionCard>
    );
  }

  const patternSections = patternTools.map(renderPatternTool);
  const scalarRows = toolRows.flatMap(row => {
    if (
      row.keys.length === 1 ||
      scopes.every(({ value }) =>
        row.keys.every(
          key => toolDefault(value.tools?.[key]) === toolDefault(value.tools?.[row.keys[0]])
        )
      )
    ) {
      return [row];
    }
    return row.keys.map(key => ({
      ...row,
      keys: [key],
      label: key === 'todoread' ? 'Todoread' : 'Todowrite',
    }));
  });
  const toolDefaults = scalarRows.flatMap(row =>
    visibleScopes.map(({ scope, value }) => {
      const fallback = toolDefault(value.tools?.[row.keys[0]]);
      if (scope !== 'all' && fallback === undefined) return null;
      if (
        !matches(...row.keys, row.label, row.description, fallback, permissionScopeLabels[scope])
      ) {
        return null;
      }
      return (
        <DefaultRuleRow
          key={`${row.keys[0]}:${scope}`}
          label={scope === 'all' ? row.label : `${row.label} (${permissionScopeLabels[scope]})`}
          description={row.description}
          target={`default for ${row.keys[0]}${scope === 'all' ? '' : ` in ${permissionScopeLabels[scope]}`}`}
          value={fallback}
          options={permissionActions}
          disabled={disabled || exceedsToolLimit(value.tools, row.keys)}
          onChange={action => updateToolDefault(scope, row.keys, action)}
          onReset={() => updateToolDefault(scope, row.keys, undefined)}
        />
      );
    })
  );
  const shellMatches = matches(
    'shell commands',
    'bash',
    'powershell',
    'zsh',
    getV2PermissionScope(document, filter).shell?.fallback
  );
  const shellRuleMatches = shellMatches
    ? undefined
    : (rule: V2ShellRule) => editedRule === rule || matches(rule.pattern, rule.action);
  const showShell =
    shellMatches ||
    scopes.some(
      ({ scope, value }) =>
        (filter === 'all' || scope === filter) &&
        (shellRuleMatches ? value.shell?.rules.some(shellRuleMatches) : false)
    );
  const showUnrestricted = matches('unrestricted mode', common.unrestricted_mode);

  return (
    <div className="grid min-w-0 gap-4">
      <div className="bg-surface-raised sticky top-0 z-10 -my-2 grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 py-2">
        <div className="relative min-w-0">
          <Label htmlFor={`${id}-search`} className="sr-only">
            Search rules
          </Label>
          <Search
            aria-hidden="true"
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2"
          />
          <Input
            ref={searchInput}
            id={`${id}-search`}
            type="search"
            className="h-8 pl-8 pointer-coarse:h-11"
            placeholder="Search by tool, pattern, or action"
            value={search}
            onChange={event => {
              setSearch(event.target.value);
              setEditedRule(null);
            }}
          />
        </div>
        <div>
          <Label htmlFor={`${id}-os`} className="sr-only">
            Operating system
          </Label>
          <OsFilter
            id={`${id}-os`}
            value={filter}
            disabled={disabled}
            onChange={scope => {
              setMoveError(null);
              setEditedRule(null);
              setFilter(scope);
            }}
          />
        </div>
        {moveError && (
          <p role="alert" className="type-label text-status-destructive col-span-full">
            {moveError}
          </p>
        )}
      </div>

      {patternSections[0]}
      {showShell && (
        <UnifiedShellRulesEditor
          document={document}
          filter={filter}
          disabled={disabled}
          matchesRule={shellRuleMatches}
          onEdit={rule => setEditedRule(rule)}
          onMoveOutsideFilter={() =>
            requestAnimationFrame(() => searchInput.current?.focus({ preventScroll: true }))
          }
          onChange={onChange}
        />
      )}
      {patternSections.slice(1)}

      {toolDefaults.some(Boolean) && (
        <PermissionSectionCard
          title="Tools"
          description="Control access to built-in tools without pattern-specific rules."
        >
          <PermissionTable name="Tool permissions" embedded>
            {toolDefaults}
          </PermissionTable>
        </PermissionSectionCard>
      )}

      {showUnrestricted && (
        <PermissionSectionCard
          title="Unrestricted mode"
          description={`Allow members to use unrestricted mode.${common.unrestricted_mode === undefined ? ' No default is set in this policy.' : ''}`}
        >
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <Label htmlFor={`${id}-unrestricted`} className="type-label font-medium">
              Allow unrestricted mode
            </Label>
            <Switch
              id={`${id}-unrestricted`}
              checked={common.unrestricted_mode === 'allow'}
              disabled={disabled}
              onCheckedChange={checked =>
                onChange(
                  setV2PermissionScope(document, 'all', {
                    ...common,
                    unrestricted_mode: checked ? 'allow' : 'deny',
                  })
                )
              }
            />
          </div>
        </PermissionSectionCard>
      )}

      {query &&
        !patternSections.some(Boolean) &&
        !showShell &&
        !toolDefaults.some(Boolean) &&
        !showUnrestricted && (
          <p role="status" className="type-label text-muted-foreground py-4">
            No rules match your search in {permissionScopeLabels[filter]}.
          </p>
        )}
    </div>
  );
}
