import { useId, useRef, useState } from 'react';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  DefaultRuleRow,
  OsFilter,
  PermissionPatternRulesTable,
  permissionActions,
  type PermissionPatternRow,
} from './PermissionPatternRulesTable';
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

export function UnifiedShellRulesEditor({
  document,
  disabled,
  onChange,
}: {
  document: AgentPermissionsV2Document;
  disabled: boolean;
  onChange: (document: AgentPermissionsV2Document) => void;
}) {
  const id = useId();
  const osFilter = useRef<HTMLButtonElement>(null);
  const [filter, setFilter] = useState<PermissionScope>('all');
  const [patternOrder, setPatternOrder] = useState<V2ShellRule[]>([]);
  const [moveError, setMoveError] = useState<string | null>(null);
  const persistedShell = getV2PermissionScope(document, filter).shell;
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
    if (filter !== 'all' && destination !== filter) {
      requestAnimationFrame(() => osFilter.current?.focus({ preventScroll: true }));
    }
  }

  return (
    <section aria-labelledby={`${id}-title`} className="grid min-w-0 gap-4">
      <div className="grid gap-1">
        <h3 id={`${id}-title`} className="type-body font-medium">
          Shell commands
        </h3>
        <p className="type-label text-muted-foreground">
          One ordered command list applies to every enabled shell. The last matching rule wins.
        </p>
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-scope`}>Operating system</Label>
        <OsFilter
          id={`${id}-scope`}
          triggerRef={osFilter}
          value={filter}
          disabled={disabled}
          onChange={scope => {
            setMoveError(null);
            setFilter(scope);
          }}
        />
        <p className="type-label text-muted-foreground">
          {persistedShell
            ? `Editing shell settings for ${permissionScopeLabels[filter]}.`
            : `Showing defaults for ${permissionScopeLabels[filter]}. The first change adds shell settings to this scope.`}
        </p>
      </div>

      <fieldset className="grid gap-3">
        <legend className="type-label mb-1 font-medium">Enabled shells</legend>
        <p className="type-label text-muted-foreground">
          A disabled shell is denied even when its command matches a rule.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          {v2ShellIdentifiers.map(identifier => {
            const switchId = `${id}-${filter}-${identifier}`;
            return (
              <div key={identifier} className="flex items-center justify-between gap-3">
                <Label htmlFor={switchId} className="type-body font-medium">
                  {shellLabels[identifier]}
                </Label>
                <Switch
                  id={switchId}
                  checked={displayedShell.allowed_shells.includes(identifier)}
                  disabled={disabled}
                  onCheckedChange={checked => toggleShell(identifier, checked)}
                />
              </div>
            );
          })}
        </div>
      </fieldset>

      <div className="grid gap-1">
        <div className="flex items-center justify-between gap-3">
          <h4 className="type-label font-medium">Command rules</h4>
          <span className="type-label text-muted-foreground tabular-nums">
            {displayedShell.rules.length}/100 in {permissionScopeLabels[filter]}
          </span>
        </div>
        <PermissionPatternRulesTable
          name="Shell commands"
          noun="command"
          rules={rows}
          order={patternOrder}
          filter={filter}
          addScope={filter}
          disabled={disabled}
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
            onReset={() => updateShell(filter, undefined)}
            resetDisabled={!persistedShell}
            resetTooltip={
              persistedShell
                ? `Remove shell settings from ${permissionScopeLabels[filter]}`
                : `No shell settings to remove from ${permissionScopeLabels[filter]}`
            }
          />
        </PermissionPatternRulesTable>
        <p className="type-label text-muted-foreground px-2">
          Commands that match no rule use All commands. Use the reset action to remove this scope’s
          shell settings.
        </p>
        {moveError && (
          <p role="alert" className="type-label text-status-destructive px-2">
            {moveError}
          </p>
        )}
      </div>
    </section>
  );
}
