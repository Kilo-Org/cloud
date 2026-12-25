import { useEffect, useState } from 'react';
import { MAX_PERMISSION_POLICY_RULES } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import {
  DefaultRuleRow,
  PermissionPatternRulesTable,
  PermissionTable,
  permissionActions,
  type PermissionPatternRow,
} from './PermissionPatternRulesTable';
import { PermissionSectionCard } from './PermissionSectionCard';
import {
  getDisplayedV2Shell,
  getV2PermissionScope,
  moveV2ShellRule,
  permissionScopeLabels,
  permissionScopes,
  setV2Shell,
  v2ShellIdentifiers,
  type AgentPermissionsV2Document,
  type PermissionScope,
  type V2ShellBlock,
  type V2ShellIdentifier,
  type V2ShellRule,
} from './permission-policy-json';

const shellLabels = { bash: 'Bash', powershell: 'PowerShell', zsh: 'zsh' } as const;
const shellAvailabilityActions = ['allow', 'deny'] as const;

export function UnifiedShellRulesEditor({
  document,
  filter,
  disabled,
  matchesRule,
  onEdit,
  onMoveOutsideFilter,
  onChange,
}: {
  document: AgentPermissionsV2Document;
  filter: PermissionScope;
  disabled: boolean;
  matchesRule?: (rule: V2ShellRule) => boolean;
  onEdit?: (rule: V2ShellRule | null) => void;
  onMoveOutsideFilter?: () => void;
  onChange: (document: AgentPermissionsV2Document) => void;
}) {
  const [patternOrder, setPatternOrder] = useState<V2ShellRule[]>([]);
  const [moveError, setMoveError] = useState<string | null>(null);

  useEffect(() => {
    setMoveError(null);
  }, [filter]);
  const displayedShell = getDisplayedV2Shell(document, filter);
  const rows = permissionScopes.flatMap(os =>
    (getV2PermissionScope(document, os).shell?.rules ?? []).map((rule, index) => ({
      rule,
      os,
      index,
    }))
  );

  function updateShell(scope: PermissionScope, shell: V2ShellBlock | undefined) {
    setMoveError(null);
    onChange(setV2Shell(document, scope, shell));
  }

  function toggleShell(identifier: V2ShellIdentifier, enabled: boolean) {
    if (displayedShell.allowed_shells.includes(identifier) === enabled) return;
    const allowedShells = enabled
      ? [...displayedShell.allowed_shells, identifier]
      : displayedShell.allowed_shells.filter(shell => shell !== identifier);
    updateShell(filter, { ...displayedShell, allowed_shells: allowedShells });
  }

  function setRules(scope: PermissionScope, rules: V2ShellRule[]) {
    updateShell(scope, { ...getDisplayedV2Shell(document, scope), rules });
  }

  function moveRule(row: PermissionPatternRow, destination: PermissionScope, index: number) {
    const moved = moveV2ShellRule(document, row.os, destination, row.index, index);
    if (!moved.ok) {
      setMoveError(moved.error);
      return;
    }
    setMoveError(null);
    onChange(moved.value);
    if (filter !== 'all' && destination !== filter) onMoveOutsideFilter?.();
  }

  return (
    <PermissionSectionCard
      title="Shell commands"
      description="One ordered command list applies to every enabled shell. The last matching rule wins."
    >
      <div>
        <PermissionTable name="Enabled shells" embedded>
          {v2ShellIdentifiers.map(identifier => {
            const enabled = displayedShell.allowed_shells.includes(identifier);
            return (
              <DefaultRuleRow
                key={identifier}
                label={shellLabels[identifier]}
                description="Allow this shell to use the shared command rules."
                target={`${shellLabels[identifier]} shell`}
                value={enabled ? 'allow' : 'deny'}
                options={shellAvailabilityActions}
                disabled={disabled}
                onChange={action => toggleShell(identifier, action === 'allow')}
              />
            );
          })}
        </PermissionTable>
      </div>

      <div className="grid">
        <div className="grid gap-1 border-y px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <h4 className="type-body font-medium">Command rules</h4>
            {displayedShell.rules.length > 80 && (
              <span className="type-label text-muted-foreground tabular-nums">
                {displayedShell.rules.length}/{MAX_PERMISSION_POLICY_RULES} rules
              </span>
            )}
          </div>
          <p className="type-label text-muted-foreground">
            Commands that match no rule use All commands. Reset restores the fallback to Ask without
            changing command rules or enabled shells.
          </p>
        </div>
        <PermissionPatternRulesTable
          name="Shell commands"
          noun="command"
          createRule={() => ({ pattern: '', action: 'ask' })}
          rules={rows}
          order={patternOrder}
          filter={filter}
          addScope={filter}
          matchesRule={matchesRule}
          disabled={disabled}
          embedded
          onEdit={onEdit}
          onOrderChange={setPatternOrder}
          onChange={setRules}
          onMoveScope={moveRule}
        >
          <DefaultRuleRow
            label="All commands (*)"
            target={`default for shell commands in ${permissionScopeLabels[filter]}`}
            value={displayedShell.fallback}
            options={permissionActions}
            disabled={disabled}
            onChange={fallback => {
              if (fallback === displayedShell.fallback) return;
              updateShell(filter, { ...displayedShell, fallback });
            }}
            onReset={() => updateShell(filter, { ...displayedShell, fallback: 'ask' })}
            resetDisabled={displayedShell.fallback === 'ask'}
            resetTooltip={`Reset fallback to Ask in ${permissionScopeLabels[filter]}`}
          />
        </PermissionPatternRulesTable>
        {moveError && (
          <p role="alert" className="type-label text-status-destructive px-4 pb-4">
            {moveError}
          </p>
        )}
      </div>
    </PermissionSectionCard>
  );
}
