import { memo, useCallback, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  MAX_PERMISSION_POLICY_RULES,
  MAX_PERMISSION_POLICY_TOOLS,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  DefaultRuleRow,
  PermissionPatternRulesTable,
  PermissionRulesToolbar,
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

const emptyRules: V2ShellRule[] = [];
const emptyOrder: V2ShellRule[] = [];

function toolRules(entry: ToolEntry | undefined): V2ShellRule[] {
  return typeof entry === 'object' ? entry.rules : emptyRules;
}

function createPatternRule(): V2ShellRule {
  return { pattern: '', action: 'ask' };
}

function exceedsToolLimit(tools: V2PermissionSet['tools'], keys: string[]) {
  const current = tools ?? {};
  return (
    Object.keys(current).length + keys.filter(key => !Object.hasOwn(current, key)).length >
    MAX_PERMISSION_POLICY_TOOLS
  );
}

function overRuleLimit(rules: V2ShellRule[], incoming = 0) {
  return rules.length + incoming > MAX_PERMISSION_POLICY_RULES;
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

type PatternToolSectionProps = {
  tool: PatternTool;
  permissionSets: Record<PermissionScope, V2PermissionSet>;
  order: V2ShellRule[];
  filter: PermissionScope;
  query: string;
  labelMatches: boolean;
  editedRule: V2ShellRule | null;
  disabled: boolean;
  addDisabled: boolean;
  onEdit: (rule: V2ShellRule | null) => void;
  onToolOrderChange: (key: string, order: V2ShellRule[]) => void;
  onToolRulesChange: (key: string, scope: PermissionScope, rules: V2ShellRule[]) => void;
  onToolMoveRule: (
    key: string,
    row: PermissionPatternRow,
    destination: PermissionScope,
    destinationIndex: number
  ) => void;
  updateToolDefault: (scope: PermissionScope, keys: string[], fallback: Action | undefined) => void;
};

function patternToolPropsEqual(prev: PatternToolSectionProps, next: PatternToolSectionProps) {
  const { permissionSets: prevSets, ...prevRest } = prev;
  const { permissionSets: nextSets, ...nextRest } = next;
  return (
    Object.keys(prevRest).every(
      key => prevRest[key as keyof typeof prevRest] === nextRest[key as keyof typeof nextRest]
    ) &&
    permissionScopes.every(
      scope =>
        prevSets[scope].tools?.[prev.tool.key] === nextSets[scope].tools?.[next.tool.key] &&
        exceedsToolLimit(prevSets[scope].tools, [prev.tool.key]) ===
          exceedsToolLimit(nextSets[scope].tools, [next.tool.key])
    )
  );
}

const PatternToolSection = memo(function PatternToolSection({
  tool,
  permissionSets,
  order,
  filter,
  query,
  labelMatches,
  editedRule,
  disabled,
  addDisabled,
  onEdit,
  onToolOrderChange,
  onToolRulesChange,
  onToolMoveRule,
  updateToolDefault,
}: PatternToolSectionProps) {
  const rules = permissionScopes.map(scope => toolRules(permissionSets[scope].tools?.[tool.key]));
  const rowsRef = useRef<{ rules: V2ShellRule[][]; rows: PermissionPatternRow[] } | null>(null);
  const cachedRows = rowsRef.current;
  const rows =
    cachedRows && cachedRows.rules.every((ruleSet, index) => ruleSet === rules[index])
      ? cachedRows.rows
      : (rowsRef.current = {
          rules,
          rows: permissionScopes.flatMap((scope, index) =>
            rules[index].map((rule, idx) => ({ rule, os: scope, index: idx }))
          ),
        }).rows;
  const matchesRule = useMemo(() => {
    if (labelMatches) return undefined;
    return (rule: V2ShellRule) =>
      editedRule === rule ||
      !query ||
      rule.pattern.toLowerCase().includes(query) ||
      rule.action.toLowerCase().includes(query);
  }, [labelMatches, query, editedRule]);
  const visibleScopes = useMemo(
    () => permissionScopes.filter(scope => filter === 'all' || scope === 'all' || scope === filter),
    [filter]
  );
  const handleOrderChange = useCallback(
    (nextOrder: V2ShellRule[]) => onToolOrderChange(tool.key, nextOrder),
    [onToolOrderChange, tool.key]
  );
  const handleRulesChange = useCallback(
    (scope: PermissionScope, rules: V2ShellRule[]) => onToolRulesChange(tool.key, scope, rules),
    [onToolRulesChange, tool.key]
  );
  const handleMoveScope = useCallback(
    (row: PermissionPatternRow, destination: PermissionScope, destinationIndex: number) =>
      onToolMoveRule(tool.key, row, destination, destinationIndex),
    [onToolMoveRule, tool.key]
  );

  return (
    <PermissionSectionCard
      title={tool.label}
      description={`${tool.description} Within each OS scope, the last matching rule wins.`}
    >
      <PermissionPatternRulesTable
        name={tool.label}
        noun={tool.noun}
        createRule={createPatternRule}
        rules={rows}
        order={order}
        filter={filter}
        addScope={filter}
        addDisabled={addDisabled}
        matchesRule={matchesRule}
        disabled={disabled}
        embedded
        onEdit={onEdit}
        onOrderChange={handleOrderChange}
        onChange={handleRulesChange}
        onMoveScope={handleMoveScope}
      >
        {visibleScopes.map(scope => {
          const entry = permissionSets[scope].tools?.[tool.key];
          if (scope !== 'all' && entry === undefined) return null;
          const fallback = toolDefault(entry);
          return (
            <DefaultRuleRow
              key={scope}
              label={`${scope === 'all' ? 'All paths (*)' : `All paths (${permissionScopeLabels[scope]})`}`}
              target={`default for ${tool.label}${scope === 'all' ? '' : ` in ${permissionScopeLabels[scope]}`}`}
              value={fallback}
              options={permissionActions}
              disabled={disabled || exceedsToolLimit(permissionSets[scope].tools, [tool.key])}
              onChange={action => updateToolDefault(scope, [tool.key], action)}
              onReset={() => updateToolDefault(scope, [tool.key], undefined)}
            />
          );
        })}
      </PermissionPatternRulesTable>
    </PermissionSectionCard>
  );
}, patternToolPropsEqual);

export function PermissionRulesEditor({
  document,
  disabled,
  toolbarAction,
  onChange,
}: {
  document: AgentPermissionsV2Document;
  disabled: boolean;
  toolbarAction?: ReactNode;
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
  const permissionSets = useMemo(
    () =>
      Object.fromEntries(
        permissionScopes.map(scope => [scope, getV2PermissionScope(document, scope)])
      ) as Record<PermissionScope, V2PermissionSet>,
    [document]
  );
  const common = permissionSets.all;
  const visibleScopes = useMemo(
    () =>
      permissionScopes
        .filter(scope => filter === 'all' || scope === 'all' || scope === filter)
        .map(scope => ({ scope, value: permissionSets[scope] })),
    [permissionSets, filter]
  );
  const matches = useCallback(
    (...values: (string | undefined)[]) =>
      !query || values.some(value => value?.toLowerCase().includes(query)),
    [query]
  );
  const latest = useRef({ document, filter, onChange });
  latest.current = { document, filter, onChange };

  const updateToolDefault = useCallback(
    (scope: PermissionScope, keys: string[], fallback: Action | undefined) => {
      const { document: currentDocument, onChange: notify } = latest.current;
      const permissionSet = getV2PermissionScope(currentDocument, scope);
      if (fallback !== undefined && exceedsToolLimit(permissionSet.tools, keys)) {
        setMoveError(
          `This would exceed the permissions limit for ${permissionScopeLabels[scope]}.`
        );
        return;
      }
      let next = currentDocument;
      for (const key of keys) {
        const entry = getV2PermissionScope(next, scope).tools?.[key];
        next = withToolEntry(next, scope, key, nextToolEntry(entry, toolRules(entry), fallback));
      }
      setMoveError(null);
      notify(next);
    },
    []
  );

  const updateToolRules = useCallback(
    (key: string, scope: PermissionScope, rules: V2ShellRule[]) => {
      const { document: currentDocument, onChange: notify } = latest.current;
      const permissionSet = getV2PermissionScope(currentDocument, scope);
      if (overRuleLimit(rules) || (rules.length && exceedsToolLimit(permissionSet.tools, [key]))) {
        setMoveError(
          `This would exceed the permissions limit for ${permissionScopeLabels[scope]}.`
        );
        return;
      }
      const entry = permissionSet.tools?.[key];
      setMoveError(null);
      notify(
        withToolEntry(currentDocument, scope, key, nextToolEntry(entry, rules, toolDefault(entry)))
      );
    },
    []
  );

  const moveToolRule = useCallback(
    (
      key: string,
      row: PermissionPatternRow,
      destination: PermissionScope,
      destinationIndex: number
    ) => {
      const { document: currentDocument, filter: currentFilter, onChange: notify } = latest.current;
      const sourceEntry = getV2PermissionScope(currentDocument, row.os).tools?.[key];
      const destinationSet = getV2PermissionScope(currentDocument, destination);
      const destinationEntry = destinationSet.tools?.[key];
      const sourceRules = [...toolRules(sourceEntry)];
      const [rule] = sourceRules.splice(row.index, 1);
      if (!rule) {
        setMoveError('The selected rule no longer exists.');
        return;
      }
      const destinationRules = [...toolRules(destinationEntry)];
      if (overRuleLimit(destinationRules, 1) || exceedsToolLimit(destinationSet.tools, [key])) {
        setMoveError(
          `Moving this rule would exceed the permissions limit for ${permissionScopeLabels[destination]}.`
        );
        return;
      }
      destinationRules.splice(destinationIndex, 0, rule);
      let next = withToolEntry(
        currentDocument,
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
      notify(next);
      if (currentFilter !== 'all' && destination !== currentFilter) {
        requestAnimationFrame(() => searchInput.current?.focus({ preventScroll: true }));
      }
    },
    []
  );

  const setToolOrder = useCallback((key: string, order: V2ShellRule[]) => {
    setPatternOrder(current => ({ ...current, [key]: order }));
  }, []);

  const patternSections = patternTools.map(tool => {
    const labelMatches = matches(
      tool.key,
      tool.label,
      tool.description,
      ...visibleScopes.map(({ value }) => toolDefault(value.tools?.[tool.key]))
    );
    if (!labelMatches) {
      const matchesRule = (rule: V2ShellRule) =>
        editedRule === rule || matches(rule.pattern, rule.action);
      const matchingScopes =
        filter === 'all' ? permissionScopes : permissionScopes.filter(scope => scope === filter);
      if (
        !matchingScopes.some(scope =>
          toolRules(permissionSets[scope].tools?.[tool.key]).some(matchesRule)
        )
      ) {
        return null;
      }
    }
    return (
      <PatternToolSection
        key={tool.key}
        tool={tool}
        permissionSets={permissionSets}
        order={patternOrder[tool.key] ?? emptyOrder}
        filter={filter}
        query={query}
        labelMatches={labelMatches}
        editedRule={labelMatches ? null : editedRule}
        disabled={disabled}
        addDisabled={exceedsToolLimit(permissionSets[filter].tools, [tool.key])}
        onEdit={setEditedRule}
        onToolOrderChange={setToolOrder}
        onToolRulesChange={updateToolRules}
        onToolMoveRule={moveToolRule}
        updateToolDefault={updateToolDefault}
      />
    );
  });
  const scalarRows = toolRows.flatMap(row => {
    if (
      row.keys.length === 1 ||
      permissionScopes.every(scope =>
        row.keys.every(
          key =>
            toolDefault(permissionSets[scope].tools?.[key]) ===
            toolDefault(permissionSets[scope].tools?.[row.keys[0]])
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
    permissionScopes.some(
      scope =>
        (filter === 'all' || scope === filter) &&
        (shellRuleMatches ? permissionSets[scope].shell?.rules.some(shellRuleMatches) : false)
    );
  const showUnrestricted = matches('unrestricted mode', common.unrestricted_mode);

  return (
    <div className="grid min-w-0 gap-4">
      <PermissionRulesToolbar
        id={id}
        search={search}
        scope={filter}
        disabled={disabled}
        searchRef={searchInput}
        action={toolbarAction}
        error={moveError}
        onSearchChange={value => {
          setSearch(value);
          setEditedRule(null);
        }}
        onScopeChange={scope => {
          setMoveError(null);
          setEditedRule(null);
          setFilter(scope);
        }}
      />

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
