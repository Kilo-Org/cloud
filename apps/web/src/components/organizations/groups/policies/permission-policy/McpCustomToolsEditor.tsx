import { memo, useCallback, useId, useMemo, useRef, useState } from 'react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  DefaultRuleRow,
  PermissionColumnHeader,
  PermissionPatternRulesTable,
  PermissionRulesToolbar,
  permissionActions,
  type PatternRule,
  type PermissionPatternRow,
  type PermissionRuleHeaders,
  type PermissionRuleSecondaryField,
} from './PermissionPatternRulesTable';
import { PermissionSectionCard } from './PermissionSectionCard';
import {
  permissionScopeLabels,
  permissionScopes,
  type AgentPermissionsV2Document,
  type PermissionScope,
} from './permission-policy-json';

type PermissionSetV2 = Omit<AgentPermissionsV2Document, 'by_os'>;
type McpToolsPolicy = NonNullable<PermissionSetV2['mcp_tools']>;
type McpToolRule = McpToolsPolicy['rules'][number];
type CustomToolsPolicy = NonNullable<PermissionSetV2['custom_tools']>;
type CustomToolRule = CustomToolsPolicy['rules'][number];
type PermissionAction = McpToolsPolicy['fallback'];
type CategoryPolicy<Rule extends PatternRule> = { fallback: PermissionAction; rules: Rule[] };
type CategoryPolicies<Rule extends PatternRule> = Partial<
  Record<PermissionScope, CategoryPolicy<Rule>>
>;

function createMcpRule(): McpToolRule {
  return { pattern: '', action: 'ask' };
}

function createCustomRule(): CustomToolRule {
  return { pattern: '', action: 'ask' };
}

function getMcpPolicy(
  document: AgentPermissionsV2Document,
  scope: PermissionScope
): CategoryPolicy<McpToolRule> | undefined {
  return permissionSetForScope(document, scope).mcp_tools;
}

function getCustomPolicy(
  document: AgentPermissionsV2Document,
  scope: PermissionScope
): CategoryPolicy<CustomToolRule> | undefined {
  return permissionSetForScope(document, scope).custom_tools;
}

const customToolSources = ['plugin', 'project'] as const;
const sourceLabels = { plugin: 'Plugin', project: 'Tool file' } as const;

export function permissionSetForScope(
  document: AgentPermissionsV2Document,
  scope: PermissionScope
): PermissionSetV2 {
  if (scope !== 'all') return document.by_os?.[scope] ?? {};
  const { by_os: _byOs, ...common } = document;
  return common;
}

function setPermissionSetForScope(
  document: AgentPermissionsV2Document,
  scope: Exclude<PermissionScope, 'all'>,
  permissionSet: PermissionSetV2
): AgentPermissionsV2Document {
  const byOs = { ...document.by_os };
  if (Object.keys(permissionSet).length > 0) byOs[scope] = permissionSet;
  else delete byOs[scope];

  const next = { ...document };
  if (Object.keys(byOs).length > 0) next.by_os = byOs;
  else delete next.by_os;
  return next;
}

export function setMcpToolsPolicy(
  document: AgentPermissionsV2Document,
  scope: PermissionScope,
  policy: McpToolsPolicy | undefined
): AgentPermissionsV2Document {
  if (scope === 'all') {
    const next = { ...document };
    if (policy) next.mcp_tools = policy;
    else delete next.mcp_tools;
    return next;
  }
  const nextScope = { ...(document.by_os?.[scope] ?? {}) };
  if (policy) nextScope.mcp_tools = policy;
  else delete nextScope.mcp_tools;
  return setPermissionSetForScope(document, scope, nextScope);
}

export function setCustomToolsPolicy(
  document: AgentPermissionsV2Document,
  scope: PermissionScope,
  policy: CustomToolsPolicy | undefined
): AgentPermissionsV2Document {
  if (scope === 'all') {
    const next = { ...document };
    if (policy) next.custom_tools = policy;
    else delete next.custom_tools;
    return next;
  }
  const nextScope = { ...(document.by_os?.[scope] ?? {}) };
  if (policy) nextScope.custom_tools = policy;
  else delete nextScope.custom_tools;
  return setPermissionSetForScope(document, scope, nextScope);
}

export function moveCategoryRule<Rule>(rules: readonly Rule[], from: number, to: number): Rule[] {
  if (from === to || from < 0 || to < 0 || from >= rules.length || to >= rules.length) {
    return [...rules];
  }
  const next = [...rules];
  const moved = next.splice(from, 1)[0];
  if (moved === undefined) return next;
  next.splice(to, 0, moved);
  return next;
}

const constraintHelp = (
  <p className="text-muted-foreground">
    If the constraint doesn't match, this rule is skipped. The last matching rule still applies,
    even if it appears earlier. The fallback applies only if no rule matches.
  </p>
);

const mcpHeaders: PermissionRuleHeaders = {
  pattern: (
    <PermissionColumnHeader label="Tool name pattern">
      <p>
        Match the normalized <code>{'{server}_{tool}'}</code> name. Use <code>*</code> as a
        wildcard.
      </p>
      <p className="text-muted-foreground">
        Examples: <code>github_search_issues</code>, <code>github_*</code>, or <code>*</code>.
      </p>
    </PermissionColumnHeader>
  ),
  secondary: (
    <PermissionColumnHeader label="URL constraint">
      <p>
        Optionally require an exact HTTP(S) host. A wildcard is allowed in the path, not the
        hostname.
      </p>
      <p className="text-muted-foreground">
        Example: <code>https://mcp.example.com/*</code>. Local MCP tools never match a URL
        constraint.
      </p>
      {constraintHelp}
    </PermissionColumnHeader>
  ),
  os: 'OS',
  action: 'Permission',
};

const mcpSecondaryField: PermissionRuleSecondaryField<McpToolRule> = {
  label: 'URL constraint',
  placeholder: 'Optional URL',
  value: rule => rule.server?.url ?? '',
  update: (rule, url) => {
    if (url) return { ...rule, server: { url } };
    const { server: _server, ...next } = rule;
    return next;
  },
};

const customHeaders: PermissionRuleHeaders = {
  pattern: (
    <PermissionColumnHeader label="Tool name pattern">
      <p>
        Match a custom tool name exactly or use <code>*</code> as a wildcard.
      </p>
      <p className="text-muted-foreground">
        Examples: <code>lint_project</code>, <code>deploy_*</code>, or <code>*</code>.
      </p>
    </PermissionColumnHeader>
  ),
  secondary: (
    <PermissionColumnHeader label="Source constraint">
      <p>Optionally limit the rule to trusted plugin or project tool-file provenance.</p>
      <p className="text-muted-foreground">
        Any source matches both. Plugin and Tool file each match only that source.
      </p>
      {constraintHelp}
    </PermissionColumnHeader>
  ),
  os: 'OS',
  action: 'Permission',
};

function customRuleWithSource(rule: CustomToolRule, value: string): CustomToolRule {
  const source = customToolSources.find(source => source === value);
  if (source) return { ...rule, source };
  const { source: _source, ...next } = rule;
  return next;
}

const customSecondaryField: PermissionRuleSecondaryField<CustomToolRule> = {
  label: 'Source constraint',
  placeholder: 'Any source',
  value: rule => (rule.source ? sourceLabels[rule.source] : 'Any source'),
  update: customRuleWithSource,
  render: ({ rule, disabled, label, onChange }) => (
    <Select
      value={rule.source ?? 'any'}
      disabled={disabled}
      onValueChange={value => onChange(customRuleWithSource(rule, value))}
    >
      <SelectTrigger
        aria-label={label}
        className="h-9 w-full rounded-none border-0 bg-transparent px-2 shadow-none focus-visible:ring-0 pointer-coarse:h-11"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="z-[70]">
        <SelectItem value="any">Any source</SelectItem>
        {customToolSources.map(source => (
          <SelectItem key={source} value={source}>
            {sourceLabels[source]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  ),
};

type ToolCategoryCardProps<Rule extends PatternRule> = {
  title: string;
  description: string;
  fallbackLabel: string;
  noun: string;
  patternPlaceholder: string;
  policies: CategoryPolicies<Rule>;
  scope: PermissionScope;
  disabled: boolean;
  headers: PermissionRuleHeaders;
  secondaryField: PermissionRuleSecondaryField<Rule>;
  createRule: () => Rule;
  getPolicy: (
    document: AgentPermissionsV2Document,
    scope: PermissionScope
  ) => CategoryPolicy<Rule> | undefined;
  setPolicy: (
    document: AgentPermissionsV2Document,
    scope: PermissionScope,
    policy: CategoryPolicy<Rule> | undefined
  ) => AgentPermissionsV2Document;
  matchesRule?: (rule: Rule) => boolean;
  onEdit: (rule: Rule | null) => void;
  setMoveError: (message: string | null) => void;
  focusScopeFilter: () => void;
  updateDocument: (
    update: (document: AgentPermissionsV2Document) => AgentPermissionsV2Document
  ) => void;
};

function ToolCategoryCardComponent<Rule extends PatternRule>({
  title,
  description,
  fallbackLabel,
  noun,
  patternPlaceholder,
  policies,
  scope,
  disabled,
  headers,
  secondaryField,
  createRule,
  getPolicy,
  setPolicy,
  matchesRule,
  onEdit,
  setMoveError,
  focusScopeFilter,
  updateDocument,
}: ToolCategoryCardProps<Rule>) {
  const [patternOrder, setPatternOrder] = useState<Rule[]>([]);
  const rows = useMemo(
    () =>
      permissionScopes.flatMap(os =>
        (policies[os]?.rules ?? []).map((rule, index) => ({ rule, os, index }))
      ),
    [policies]
  );

  const setRules = useCallback(
    (ruleScope: PermissionScope, rules: Rule[]) => {
      setMoveError(null);
      updateDocument(document => {
        const current = getPolicy(document, ruleScope);
        return setPolicy(document, ruleScope, {
          fallback: current?.fallback ?? 'ask',
          rules,
        });
      });
    },
    [getPolicy, setMoveError, setPolicy, updateDocument]
  );

  const moveRule = useCallback(
    (row: PermissionPatternRow<Rule>, destination: PermissionScope, destinationIndex: number) => {
      let moved = false;
      updateDocument(document => {
        const sourcePolicy = getPolicy(document, row.os);
        if (!sourcePolicy) {
          setMoveError(`The selected ${noun} no longer exists.`);
          return document;
        }
        const sourceRules = [...sourcePolicy.rules];
        const [rule] = sourceRules.splice(row.index, 1);
        if (!rule) {
          setMoveError(`The selected ${noun} no longer exists.`);
          return document;
        }
        const destinationPolicy = getPolicy(document, destination);
        const destinationRules = [...(destinationPolicy?.rules ?? [])];
        if (destinationRules.length >= 100) {
          setMoveError(
            `This would exceed the ${title} rule limit for ${permissionScopeLabels[destination]}.`
          );
          return document;
        }
        destinationRules.splice(destinationIndex, 0, rule);
        let next = setPolicy(document, row.os, { ...sourcePolicy, rules: sourceRules });
        next = setPolicy(next, destination, {
          fallback: destinationPolicy?.fallback ?? 'ask',
          rules: destinationRules,
        });
        setMoveError(null);
        moved = true;
        return next;
      });
      if (moved && scope !== 'all' && destination !== scope) {
        requestAnimationFrame(focusScopeFilter);
      }
    },
    [focusScopeFilter, getPolicy, noun, scope, setMoveError, setPolicy, title, updateDocument]
  );

  return (
    <PermissionSectionCard title={title} description={description}>
      <PermissionPatternRulesTable<Rule>
        name={title}
        noun={noun}
        patternPlaceholder={patternPlaceholder}
        addLabel="Add rule"
        createRule={createRule}
        headers={headers}
        secondaryField={secondaryField}
        rules={rows}
        order={patternOrder}
        filter={scope}
        addScope={scope}
        matchesRule={matchesRule}
        disabled={disabled}
        embedded
        onEdit={onEdit}
        onOrderChange={setPatternOrder}
        onChange={setRules}
        onMoveScope={moveRule}
      >
        {permissionScopes.map(ruleScope => {
          const scopedPolicy = policies[ruleScope];
          if (scope !== 'all' && ruleScope !== scope) return null;
          if (ruleScope !== 'all' && !scopedPolicy) return null;
          const scopeLabel = permissionScopeLabels[ruleScope];
          return (
            <DefaultRuleRow
              key={ruleScope}
              label={
                ruleScope === 'all' ? `${fallbackLabel} (*)` : `${fallbackLabel} (${scopeLabel})`
              }
              target={`default for ${title.toLowerCase()} in ${scopeLabel}`}
              value={scopedPolicy?.fallback}
              options={permissionActions}
              disabled={disabled}
              labelColumnSpan={3}
              onChange={fallback =>
                updateDocument(document => {
                  const current = getPolicy(document, ruleScope);
                  return setPolicy(document, ruleScope, {
                    fallback,
                    rules: current?.rules ?? [],
                  });
                })
              }
              onRemove={
                scopedPolicy?.rules.length === 0
                  ? () => {
                      focusScopeFilter();
                      updateDocument(document => setPolicy(document, ruleScope, undefined));
                    }
                  : undefined
              }
              onReset={() => {
                updateDocument(document => {
                  const current = getPolicy(document, ruleScope);
                  return current
                    ? setPolicy(document, ruleScope, { ...current, fallback: 'ask' })
                    : document;
                });
              }}
              resetDisabled={scopedPolicy?.fallback === 'ask'}
              resetTooltip={`Reset fallback to Ask in ${scopeLabel}`}
            />
          );
        })}
      </PermissionPatternRulesTable>
    </PermissionSectionCard>
  );
}

const ToolCategoryCard = memo(
  ToolCategoryCardComponent
) as unknown as typeof ToolCategoryCardComponent;

export function McpCustomToolsEditor({
  document,
  disabled,
  onChange,
}: {
  document: AgentPermissionsV2Document;
  disabled: boolean;
  onChange: (document: AgentPermissionsV2Document) => void;
}) {
  const id = useId();
  const scopeTrigger = useRef<HTMLButtonElement>(null);
  const documentRef = useRef(document);
  documentRef.current = document;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const updateDocument = useCallback(
    (update: (document: AgentPermissionsV2Document) => AgentPermissionsV2Document) => {
      const current = documentRef.current;
      const next = update(current);
      if (next !== current) onChangeRef.current(next);
    },
    []
  );
  const [scope, setScope] = useState<PermissionScope>('all');
  const [search, setSearch] = useState('');
  const [moveError, setMoveError] = useState<string | null>(null);
  const [editedMcpRule, setEditedMcpRule] = useState<McpToolRule | null>(null);
  const [editedCustomRule, setEditedCustomRule] = useState<CustomToolRule | null>(null);
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const matchesMcpRule = useMemo(() => {
    if (!normalizedSearch) return undefined;
    return (rule: McpToolRule) =>
      editedMcpRule === rule ||
      [rule.pattern, rule.server?.url, rule.action].some(value =>
        value?.toLocaleLowerCase().includes(normalizedSearch)
      );
  }, [editedMcpRule, normalizedSearch]);
  const matchesCustomRule = useMemo(() => {
    if (!normalizedSearch) return undefined;
    return (rule: CustomToolRule) =>
      editedCustomRule === rule ||
      [
        rule.pattern,
        rule.source,
        rule.source ? sourceLabels[rule.source] : 'Any source',
        rule.action,
      ].some(value => value?.toLocaleLowerCase().includes(normalizedSearch));
  }, [editedCustomRule, normalizedSearch]);
  const mcpPolicies = useMemo<CategoryPolicies<McpToolRule>>(
    () => ({
      all: document.mcp_tools,
      linux: document.by_os?.linux?.mcp_tools,
      macos: document.by_os?.macos?.mcp_tools,
      windows: document.by_os?.windows?.mcp_tools,
    }),
    [
      document.mcp_tools,
      document.by_os?.linux?.mcp_tools,
      document.by_os?.macos?.mcp_tools,
      document.by_os?.windows?.mcp_tools,
    ]
  );
  const customPolicies = useMemo<CategoryPolicies<CustomToolRule>>(
    () => ({
      all: document.custom_tools,
      linux: document.by_os?.linux?.custom_tools,
      macos: document.by_os?.macos?.custom_tools,
      windows: document.by_os?.windows?.custom_tools,
    }),
    [
      document.custom_tools,
      document.by_os?.linux?.custom_tools,
      document.by_os?.macos?.custom_tools,
      document.by_os?.windows?.custom_tools,
    ]
  );

  const focusScopeFilter = useCallback(() => {
    scopeTrigger.current?.focus({ preventScroll: true });
  }, []);

  const clearFilterState = useCallback(() => {
    setMoveError(null);
    setEditedMcpRule(null);
    setEditedCustomRule(null);
  }, []);

  const onSearchChange = useCallback(
    (value: string) => {
      setSearch(value);
      clearFilterState();
    },
    [clearFilterState]
  );

  const onScopeChange = useCallback(
    (nextScope: PermissionScope) => {
      setScope(nextScope);
      clearFilterState();
    },
    [clearFilterState]
  );

  return (
    <div className="grid min-w-0 gap-4">
      <PermissionRulesToolbar
        id={id}
        search={search}
        scope={scope}
        disabled={disabled}
        scopeTriggerRef={scopeTrigger}
        error={moveError}
        onSearchChange={onSearchChange}
        onScopeChange={onScopeChange}
      />

      <ToolCategoryCard<McpToolRule>
        title="MCP tools"
        description="Control tools exposed by local and remote MCP servers. Within each OS scope, the last matching rule wins."
        fallbackLabel="All MCP tools"
        noun="MCP rule"
        patternPlaceholder="server_tool or server_*"
        policies={mcpPolicies}
        scope={scope}
        disabled={disabled}
        headers={mcpHeaders}
        secondaryField={mcpSecondaryField}
        createRule={createMcpRule}
        getPolicy={getMcpPolicy}
        setPolicy={setMcpToolsPolicy}
        matchesRule={matchesMcpRule}
        onEdit={setEditedMcpRule}
        setMoveError={setMoveError}
        focusScopeFilter={focusScopeFilter}
        updateDocument={updateDocument}
      />

      <ToolCategoryCard<CustomToolRule>
        title="Custom tools"
        description="Control plugin tools and project tool files. Within each OS scope, the last matching rule wins."
        fallbackLabel="All custom tools"
        noun="custom rule"
        patternPlaceholder="tool_name or tool_*"
        policies={customPolicies}
        scope={scope}
        disabled={disabled}
        headers={customHeaders}
        secondaryField={customSecondaryField}
        createRule={createCustomRule}
        getPolicy={getCustomPolicy}
        setPolicy={setCustomToolsPolicy}
        matchesRule={matchesCustomRule}
        onEdit={setEditedCustomRule}
        setMoveError={setMoveError}
        focusScopeFilter={focusScopeFilter}
        updateDocument={updateDocument}
      />
    </div>
  );
}
