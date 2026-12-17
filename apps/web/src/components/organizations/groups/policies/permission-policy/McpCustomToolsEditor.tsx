import { useId, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { Button, type ButtonProps } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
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
type CategoryRule = { pattern: string; action: PermissionAction };
type CategoryPolicy<Rule extends CategoryRule> = { fallback: PermissionAction; rules: Rule[] };
type RuleEntry<Rule extends CategoryRule> = { key: number; rule: Rule };
type RuleKeyMap = WeakMap<object, number>;

const permissionActions = ['allow', 'ask', 'deny'] as const satisfies readonly PermissionAction[];
const customToolSources = ['plugin', 'project'] as const;
const actionLabels = { allow: 'Allow', ask: 'Ask', deny: 'Deny' } as const;
const sourceLabels = { plugin: 'Plugin', project: 'Tool file' } as const;

export function permissionSetForScope(
  document: AgentPermissionsV2Document,
  scope: PermissionScope
): PermissionSetV2 {
  if (scope !== 'all') return document.by_os?.[scope] ?? {};
  const { by_os: _byOs, ...common } = document;
  return common;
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
  return { ...document, by_os: { ...document.by_os, [scope]: nextScope } };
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
  return { ...document, by_os: { ...document.by_os, [scope]: nextScope } };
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

function IconButton({
  label,
  className,
  children,
  ...props
}: Omit<ButtonProps, 'size' | 'variant' | 'type' | 'title'> & {
  label: string;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className={cn('pointer-coarse:size-11 disabled:pointer-events-auto', className)}
          aria-label={label}
          {...props}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent
        sideOffset={5}
        className="pointer-events-none z-[80] [div[data-radix-popper-content-wrapper]:has(>_&)]:pointer-events-none"
      >
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

function CategoryEditor<Rule extends CategoryRule>({
  title,
  description,
  scope,
  policy,
  disabled,
  createRule,
  constraint,
  onChange,
}: {
  title: string;
  description: string;
  scope: PermissionScope;
  policy: CategoryPolicy<Rule> | undefined;
  disabled: boolean;
  createRule: () => Rule;
  constraint: (rule: Rule, onChange: (rule: Rule) => void, id: string) => ReactNode;
  onChange: (policy: CategoryPolicy<Rule> | undefined) => void;
}) {
  const id = useId();
  const ruleKeys = useRef<RuleKeyMap>(new WeakMap());
  const nextRuleKey = useRef(0);
  const entries = policy
    ? (() => {
        const keys = policy.rules.map(rule => {
          const existing = ruleKeys.current.get(rule);
          if (existing !== undefined) return existing;
          const key = ++nextRuleKey.current;
          ruleKeys.current.set(rule, key);
          return key;
        });
        return policy.rules.flatMap((rule, index) => {
          const key = keys[index];
          return key === undefined ? [] : [{ key, rule }];
        });
      })()
    : [];

  function updateRules(rules: Rule[]) {
    if (!policy) return;
    for (const rule of rules) {
      if (ruleKeys.current.has(rule)) continue;
      ruleKeys.current.set(rule, ++nextRuleKey.current);
    }
    onChange({ ...policy, rules });
  }

  function changeRule(entry: RuleEntry<Rule>, rule: Rule) {
    if (!policy) return;
    ruleKeys.current.set(rule, entry.key);
    onChange({
      ...policy,
      rules: policy.rules.map(item => (item === entry.rule ? rule : item)),
    });
  }

  return (
    <section aria-labelledby={`${id}-title`} className="grid gap-3 border-t pt-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 gap-1">
          <h3 id={`${id}-title`} className="type-body font-medium">
            {title}
          </h3>
          <p id={`${id}-description`} className="type-label text-muted-foreground">
            {description}
          </p>
        </div>
        {policy ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => onChange(undefined)}
          >
            Remove section
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="pointer-coarse:h-11"
            disabled={disabled}
            onClick={() => onChange({ fallback: 'ask', rules: [] })}
          >
            <Plus aria-hidden="true" /> Add for {permissionScopeLabels[scope]}
          </Button>
        )}
      </div>

      {policy && (
        <>
          <div className="grid max-w-48 gap-1.5">
            <Label htmlFor={`${id}-fallback`}>Fallback</Label>
            <Select
              value={policy.fallback}
              disabled={disabled}
              onValueChange={value => {
                const fallback = permissionActions.find(action => action === value);
                if (fallback) onChange({ ...policy, fallback });
              }}
            >
              <SelectTrigger id={`${id}-fallback`} className="w-full pointer-coarse:h-11">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="z-[70]">
                {permissionActions.map(action => (
                  <SelectItem key={action} value={action}>
                    {actionLabels[action]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {policy.rules.length > 0 && (
            <p className="type-label text-muted-foreground">
              The last rule whose name and constraints match wins within this section.
            </p>
          )}

          <ol className="grid gap-4">
            {entries.map(({ key, rule }, index) => {
              const target = `${title} rule ${index + 1}`;
              return (
                <li key={key} className="grid gap-3 border-t pt-3 first:border-t-0 first:pt-0">
                  <div className="flex items-center justify-between gap-3">
                    <span className="type-label text-muted-foreground font-medium">
                      Rule {index + 1}
                    </span>
                    <div className="flex items-center">
                      <IconButton
                        label={`Move ${target} up`}
                        disabled={disabled || index === 0}
                        onClick={() =>
                          updateRules(moveCategoryRule(policy.rules, index, index - 1))
                        }
                      >
                        <ArrowUp aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={`Move ${target} down`}
                        disabled={disabled || index === policy.rules.length - 1}
                        onClick={() =>
                          updateRules(moveCategoryRule(policy.rules, index, index + 1))
                        }
                      >
                        <ArrowDown aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={`Delete ${target}`}
                        disabled={disabled}
                        onClick={() => updateRules(policy.rules.filter((_, i) => i !== index))}
                      >
                        <Trash2 aria-hidden="true" />
                      </IconButton>
                    </div>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem]">
                    <div className="grid gap-1.5">
                      <Label htmlFor={`${id}-pattern-${index}`}>Name or glob</Label>
                      <Input
                        id={`${id}-pattern-${index}`}
                        value={rule.pattern}
                        disabled={disabled}
                        maxLength={512}
                        spellCheck={false}
                        aria-invalid={!rule.pattern.trim()}
                        aria-describedby={`${id}-description`}
                        placeholder="tool_name or tool_*"
                        onChange={event =>
                          changeRule({ key, rule }, { ...rule, pattern: event.target.value })
                        }
                      />
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor={`${id}-action-${index}`}>Action</Label>
                      <Select
                        value={rule.action}
                        disabled={disabled}
                        onValueChange={value => {
                          const action = permissionActions.find(action => action === value);
                          if (action) changeRule({ key, rule }, { ...rule, action });
                        }}
                      >
                        <SelectTrigger
                          id={`${id}-action-${index}`}
                          className="w-full pointer-coarse:h-11"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="z-[70]">
                          {permissionActions.map(action => (
                            <SelectItem key={action} value={action}>
                              {actionLabels[action]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  {constraint(
                    rule,
                    next => changeRule({ key, rule }, next),
                    `${id}-constraint-${index}`
                  )}
                </li>
              );
            })}
          </ol>

          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-self-start pointer-coarse:h-11"
            disabled={disabled || policy.rules.length >= 100}
            onClick={() => updateRules([...policy.rules, createRule()])}
          >
            <Plus aria-hidden="true" /> Add rule
          </Button>
        </>
      )}
    </section>
  );
}

function McpConstraint({
  rule,
  id,
  disabled,
  onChange,
}: {
  rule: McpToolRule;
  id: string;
  disabled: boolean;
  onChange: (rule: McpToolRule) => void;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>Remote MCP URL constraint</Label>
      <Input
        id={id}
        value={rule.server?.url ?? ''}
        disabled={disabled}
        maxLength={512}
        spellCheck={false}
        inputMode="url"
        placeholder="https://mcp.example.com/*"
        aria-describedby={`${id}-help${rule.action === 'deny' && rule.server ? ` ${id}-warning` : ''}`}
        onChange={event => {
          const url = event.target.value;
          if (url) onChange({ ...rule, server: { url } });
          else {
            const { server: _server, ...next } = rule;
            onChange(next);
          }
        }}
      />
      <p id={`${id}-help`} className="type-label text-muted-foreground">
        Optional. Matches configured remote endpoints only; local MCP tools never match a URL
        constraint.
      </p>
      {rule.action === 'deny' && rule.server && (
        <p id={`${id}-warning`} className="type-label text-status-warning">
          This URL constraint narrows the deny. Other matching tools continue to later rules or the
          fallback.
        </p>
      )}
    </div>
  );
}

function CustomConstraint({
  rule,
  id,
  disabled,
  onChange,
}: {
  rule: CustomToolRule;
  id: string;
  disabled: boolean;
  onChange: (rule: CustomToolRule) => void;
}) {
  return (
    <div className="grid max-w-64 gap-1.5">
      <Label htmlFor={id}>Source constraint</Label>
      <Select
        value={rule.source ?? 'any'}
        disabled={disabled}
        onValueChange={value => {
          const source = customToolSources.find(source => source === value);
          if (source) onChange({ ...rule, source });
          else {
            const { source: _source, ...next } = rule;
            onChange(next);
          }
        }}
      >
        <SelectTrigger
          id={id}
          className="w-full pointer-coarse:h-11"
          aria-describedby={`${id}-help${rule.action === 'deny' && rule.source ? ` ${id}-warning` : ''}`}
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
      <p id={`${id}-help`} className="type-label text-muted-foreground">
        Optional. Source matching uses trusted plugin or project tool-file provenance.
      </p>
      {rule.action === 'deny' && rule.source && (
        <p id={`${id}-warning`} className="type-label text-status-warning">
          This source constraint narrows the deny. Other matching tools continue to later rules or
          the fallback.
        </p>
      )}
    </div>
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
  const [scope, setScope] = useState<PermissionScope>('all');
  const permissionSet = permissionSetForScope(document, scope);

  return (
    <div className="grid min-w-0 gap-4">
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-scope`}>Tool category operating system</Label>
        <Select
          value={scope}
          disabled={disabled}
          onValueChange={value => {
            const next = permissionScopes.find(scope => scope === value);
            if (next) setScope(next);
          }}
        >
          <SelectTrigger id={`${id}-scope`} className="w-full pointer-coarse:h-11">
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
        <p className="type-label text-muted-foreground">
          All OS rules apply everywhere. OS-specific rules add another policy layer for that
          runtime.
        </p>
      </div>

      <CategoryEditor
        title="MCP tools"
        description="Set a category fallback and ordered name globs. A normalized name or glob is not verified server identity; local MCP allows are name-only."
        scope={scope}
        policy={permissionSet.mcp_tools}
        disabled={disabled}
        createRule={() => ({ pattern: '', action: 'ask' })}
        constraint={(rule, change, constraintId) => (
          <McpConstraint rule={rule} id={constraintId} disabled={disabled} onChange={change} />
        )}
        onChange={policy => onChange(setMcpToolsPolicy(document, scope, policy))}
      />

      <CategoryEditor
        title="Custom tools"
        description="Set a separate fallback and ordered name globs for plugin tools and project tool files. A name or glob does not establish trusted provenance."
        scope={scope}
        policy={permissionSet.custom_tools}
        disabled={disabled}
        createRule={() => ({ pattern: '', action: 'ask' })}
        constraint={(rule, change, constraintId) => (
          <CustomConstraint rule={rule} id={constraintId} disabled={disabled} onChange={change} />
        )}
        onChange={policy => onChange(setCustomToolsPolicy(document, scope, policy))}
      />
    </div>
  );
}
