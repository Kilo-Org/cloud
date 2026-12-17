import { useId, useRef, useState } from 'react';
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
      <p className="text-muted-foreground">
        A URL constraint narrows a Deny rule; other endpoints continue to later rules or the
        fallback.
      </p>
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
      <p className="text-muted-foreground">
        A source constraint narrows a Deny rule; other sources continue to later rules or the
        fallback.
      </p>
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

function ToolCategoryCard<Rule extends PatternRule>({
  title,
  description,
  fallbackLabel,
  noun,
  patternPlaceholder,
  document,
  scope,
  disabled,
  headers,
  secondaryField,
  createRule,
  getPolicy,
  setPolicy,
  matchesRule,
  onEdit,
  onMoveOutsideScope,
  onChange,
}: {
  title: string;
  description: string;
  fallbackLabel: string;
  noun: string;
  patternPlaceholder: string;
  document: AgentPermissionsV2Document;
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
  onMoveOutsideScope: () => void;
  onChange: (document: AgentPermissionsV2Document) => void;
}) {
  const [patternOrder, setPatternOrder] = useState<Rule[]>([]);
  const [moveError, setMoveError] = useState<string | null>(null);
  const rows = permissionScopes.flatMap(os =>
    (getPolicy(document, os)?.rules ?? []).map((rule, index) => ({ rule, os, index }))
  );

  function setRules(ruleScope: PermissionScope, rules: Rule[]) {
    const current = getPolicy(document, ruleScope);
    setMoveError(null);
    if (ruleScope !== 'all' && rules.length === 0) {
      onChange(setPolicy(document, ruleScope, undefined));
      return;
    }
    onChange(
      setPolicy(document, ruleScope, {
        fallback: current?.fallback ?? 'ask',
        rules,
      })
    );
  }

  function moveRule(
    row: PermissionPatternRow<Rule>,
    destination: PermissionScope,
    destinationIndex: number
  ) {
    const sourcePolicy = getPolicy(document, row.os);
    if (!sourcePolicy) {
      setMoveError(`The selected ${noun} no longer exists.`);
      return;
    }
    const sourceRules = [...sourcePolicy.rules];
    const [rule] = sourceRules.splice(row.index, 1);
    if (!rule) {
      setMoveError(`The selected ${noun} no longer exists.`);
      return;
    }
    const destinationPolicy = getPolicy(document, destination);
    const destinationRules = [...(destinationPolicy?.rules ?? [])];
    if (destinationRules.length >= 100) {
      setMoveError(
        `This would exceed the ${title} rule limit for ${permissionScopeLabels[destination]}.`
      );
      return;
    }
    destinationRules.splice(destinationIndex, 0, rule);
    let next = setPolicy(
      document,
      row.os,
      row.os !== 'all' && sourceRules.length === 0
        ? undefined
        : { ...sourcePolicy, rules: sourceRules }
    );
    next = setPolicy(next, destination, {
      fallback: destinationPolicy?.fallback ?? 'ask',
      rules: destinationRules,
    });
    setMoveError(null);
    onChange(next);
    if (scope !== 'all' && destination !== scope) requestAnimationFrame(onMoveOutsideScope);
  }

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
          const scopedPolicy = getPolicy(document, ruleScope);
          if (scope !== 'all' && ruleScope !== scope) return null;
          if (ruleScope !== 'all' && !scopedPolicy) return null;
          const scopeLabel = permissionScopeLabels[ruleScope];
          const removesEmptyScope =
            ruleScope !== 'all' && !!scopedPolicy && scopedPolicy.rules.length === 0;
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
                onChange(
                  setPolicy(document, ruleScope, {
                    fallback,
                    rules: scopedPolicy?.rules ?? [],
                  })
                )
              }
              onReset={() =>
                onChange(
                  setPolicy(
                    document,
                    ruleScope,
                    removesEmptyScope || !scopedPolicy
                      ? undefined
                      : { ...scopedPolicy, fallback: 'ask' }
                  )
                )
              }
              resetDisabled={
                !scopedPolicy || (!removesEmptyScope && scopedPolicy.fallback === 'ask')
              }
              resetTooltip={
                removesEmptyScope
                  ? `Remove empty ${title.toLowerCase()} policy from ${scopeLabel}`
                  : `Reset fallback to Ask in ${scopeLabel}`
              }
            />
          );
        })}
      </PermissionPatternRulesTable>
      {moveError && (
        <p role="alert" className="type-label text-status-destructive px-4 pb-4">
          {moveError}
        </p>
      )}
    </PermissionSectionCard>
  );
}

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
  const [scope, setScope] = useState<PermissionScope>('all');
  const [search, setSearch] = useState('');
  const [editedMcpRule, setEditedMcpRule] = useState<McpToolRule | null>(null);
  const [editedCustomRule, setEditedCustomRule] = useState<CustomToolRule | null>(null);
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const matchesMcpRule = normalizedSearch
    ? (rule: McpToolRule) =>
        editedMcpRule === rule ||
        [rule.pattern, rule.server?.url, rule.action].some(value =>
          value?.toLocaleLowerCase().includes(normalizedSearch)
        )
    : undefined;
  const matchesCustomRule = normalizedSearch
    ? (rule: CustomToolRule) =>
        editedCustomRule === rule ||
        [
          rule.pattern,
          rule.source,
          rule.source ? sourceLabels[rule.source] : 'Any source',
          rule.action,
        ].some(value => value?.toLocaleLowerCase().includes(normalizedSearch))
    : undefined;

  function clearEditedRules() {
    setEditedMcpRule(null);
    setEditedCustomRule(null);
  }

  return (
    <div className="grid min-w-0 gap-4">
      <PermissionRulesToolbar
        id={id}
        search={search}
        scope={scope}
        disabled={disabled}
        scopeTriggerRef={scopeTrigger}
        onSearchChange={value => {
          setSearch(value);
          clearEditedRules();
        }}
        onScopeChange={nextScope => {
          setScope(nextScope);
          clearEditedRules();
        }}
      />

      <ToolCategoryCard<McpToolRule>
        title="MCP tools"
        description="Control tools exposed by local and remote MCP servers. Within each OS scope, the last matching rule wins."
        fallbackLabel="All MCP tools"
        noun="MCP rule"
        patternPlaceholder="server_tool or server_*"
        document={document}
        scope={scope}
        disabled={disabled}
        headers={mcpHeaders}
        secondaryField={mcpSecondaryField}
        createRule={() => ({ pattern: '', action: 'ask' })}
        getPolicy={(currentDocument, ruleScope) =>
          permissionSetForScope(currentDocument, ruleScope).mcp_tools
        }
        setPolicy={setMcpToolsPolicy}
        matchesRule={matchesMcpRule}
        onEdit={setEditedMcpRule}
        onMoveOutsideScope={() => scopeTrigger.current?.focus({ preventScroll: true })}
        onChange={onChange}
      />

      <ToolCategoryCard<CustomToolRule>
        title="Custom tools"
        description="Control plugin tools and project tool files. Within each OS scope, the last matching rule wins."
        fallbackLabel="All custom tools"
        noun="custom rule"
        patternPlaceholder="tool_name or tool_*"
        document={document}
        scope={scope}
        disabled={disabled}
        headers={customHeaders}
        secondaryField={customSecondaryField}
        createRule={() => ({ pattern: '', action: 'ask' })}
        getPolicy={(currentDocument, ruleScope) =>
          permissionSetForScope(currentDocument, ruleScope).custom_tools
        }
        setPolicy={setCustomToolsPolicy}
        matchesRule={matchesCustomRule}
        onEdit={setEditedCustomRule}
        onMoveOutsideScope={() => scopeTrigger.current?.focus({ preventScroll: true })}
        onChange={onChange}
      />
    </div>
  );
}
