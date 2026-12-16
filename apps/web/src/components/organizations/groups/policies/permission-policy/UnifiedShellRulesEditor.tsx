import { useId, useRef, useState } from 'react';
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
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  createV2ShellBlock,
  getV2PermissionScope,
  permissionScopeLabels,
  permissionScopes,
  setV2Shell,
  v2ShellIdentifiers,
  type AgentPermissionsV2Document,
  type PermissionScope,
  type V2ShellBlock,
  type V2ShellIdentifier,
} from './permission-policy-json';

const actionLabels = { allow: 'Allow', ask: 'Ask', deny: 'Deny' } as const;
const shellLabels = { bash: 'Bash', powershell: 'PowerShell', zsh: 'zsh' } as const;
const actions = ['allow', 'ask', 'deny'] as const satisfies readonly V2ShellBlock['fallback'][];

function IconButton({ label, ...props }: Omit<ButtonProps, 'size' | 'variant'> & { label: string }) {
  return (
    <Tooltip delayDuration={250} disableHoverableContent>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          className="text-muted-foreground pointer-coarse:size-11"
          {...props}
        />
      </TooltipTrigger>
      <TooltipContent sideOffset={5} className="z-[80]">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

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
  const focusRule = useRef<V2ShellBlock['rules'][number] | null>(null);
  const [scope, setScope] = useState<PermissionScope>('all');
  const shell = getV2PermissionScope(document, scope).shell;

  function updateShell(next: V2ShellBlock | undefined) {
    onChange(setV2Shell(document, scope, next));
  }

  function updateRule(index: number, rule: V2ShellBlock['rules'][number]) {
    if (!shell) return;
    updateShell({ ...shell, rules: shell.rules.map((current, i) => (i === index ? rule : current)) });
  }

  function moveRule(index: number, direction: -1 | 1) {
    if (!shell) return;
    const destination = index + direction;
    const currentRule = shell.rules[index];
    const destinationRule = shell.rules[destination];
    if (!currentRule || !destinationRule) return;
    const rules = [...shell.rules];
    rules[index] = destinationRule;
    rules[destination] = currentRule;
    updateShell({ ...shell, rules });
  }

  function toggleShell(identifier: V2ShellIdentifier, enabled: boolean) {
    if (!shell) return;
    const allowedShells = enabled
      ? [...shell.allowed_shells, identifier]
      : shell.allowed_shells.filter(shell => shell !== identifier);
    updateShell({ ...shell, allowed_shells: allowedShells });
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
        <Select
          value={scope}
          disabled={disabled}
          onValueChange={value => {
            const selected = permissionScopes.find(option => option === value);
            if (selected) setScope(selected);
          }}
        >
          <SelectTrigger id={`${id}-scope`} className="w-full pointer-coarse:h-11">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="z-[70]">
            {permissionScopes.map(option => (
              <SelectItem key={option} value={option}>
                {permissionScopeLabels[option]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="type-label text-muted-foreground">
          {scope === 'all'
            ? 'All OS is the baseline for every member.'
            : `${permissionScopeLabels[scope]} rules add restrictions without replacing All OS.`}
        </p>
      </div>

      {!shell ? (
        <div className="bg-muted/20 grid gap-3 rounded-md border p-3">
          <p className="type-label text-muted-foreground">
            No shell commands are set for {permissionScopeLabels[scope]}. This scope adds no
            shell-specific restriction.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-self-start pointer-coarse:h-11"
            disabled={disabled}
            onClick={() => updateShell(createV2ShellBlock())}
          >
            <Plus aria-hidden="true" /> Add shell commands
          </Button>
        </div>
      ) : (
        <div className="grid gap-5">
          <fieldset className="grid gap-3">
            <legend className="type-label mb-1 font-medium">Enabled shells</legend>
            <p className="type-label text-muted-foreground">
              A disabled shell is denied even when its command matches a rule.
            </p>
            <div className="grid gap-3 sm:grid-cols-3">
              {v2ShellIdentifiers.map(identifier => {
                const switchId = `${id}-${scope}-${identifier}`;
                return (
                  <div key={identifier} className="flex items-center justify-between gap-3">
                    <Label htmlFor={switchId} className="type-body font-medium">
                      {shellLabels[identifier]}
                    </Label>
                    <Switch
                      id={switchId}
                      checked={shell.allowed_shells.includes(identifier)}
                      disabled={disabled}
                      onCheckedChange={checked => toggleShell(identifier, checked)}
                    />
                  </div>
                );
              })}
            </div>
          </fieldset>

          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-fallback`}>All commands fallback</Label>
            <Select
              value={shell.fallback}
              disabled={disabled}
              onValueChange={value => {
                const action = actions.find(action => action === value);
                if (action) updateShell({ ...shell, fallback: action });
              }}
            >
              <SelectTrigger id={`${id}-fallback`} className="w-full pointer-coarse:h-11">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="z-[70]">
                {actions.map(action => (
                  <SelectItem key={action} value={action}>
                    {actionLabels[action]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="type-label text-muted-foreground">
              Applies when an understood command matches no rule in this list.
            </p>
          </div>

          <div className="grid gap-2">
            <div className="flex items-center justify-between gap-3">
              <h4 className="type-label font-medium">Command rules</h4>
              <span className="type-label text-muted-foreground tabular-nums">
                {shell.rules.length}/100
              </span>
            </div>
            {shell.rules.length > 0 ? (
              <ol aria-label="Shell command rules" className="grid gap-2">
                {shell.rules.map((rule, index) => (
                  <li
                    key={index}
                    className="grid min-w-0 gap-2 rounded-md border p-2 sm:grid-cols-[minmax(0,1fr)_8rem_auto] sm:items-center"
                  >
                    <Input
                      ref={element => {
                        if (element && focusRule.current === rule) {
                          focusRule.current = null;
                          element.focus();
                        }
                      }}
                      aria-label={`Command pattern ${index + 1}`}
                      value={rule.pattern}
                      maxLength={512}
                      spellCheck={false}
                      disabled={disabled}
                      className="font-mono"
                      aria-invalid={!rule.pattern.trim()}
                      onChange={event => updateRule(index, { ...rule, pattern: event.target.value })}
                    />
                    <Select
                      value={rule.action}
                      disabled={disabled}
                      onValueChange={value => {
                        const action = actions.find(action => action === value);
                        if (action) updateRule(index, { ...rule, action });
                      }}
                    >
                      <SelectTrigger
                        aria-label={`Action for command pattern ${index + 1}`}
                        className="w-full pointer-coarse:h-11"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="z-[70]">
                        {actions.map(action => (
                          <SelectItem key={action} value={action}>
                            {actionLabels[action]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <div className="flex justify-end gap-1">
                      <IconButton
                        label={`Move command pattern ${index + 1} up`}
                        disabled={disabled || index === 0}
                        onClick={() => moveRule(index, -1)}
                      >
                        <ArrowUp aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={`Move command pattern ${index + 1} down`}
                        disabled={disabled || index === shell.rules.length - 1}
                        onClick={() => moveRule(index, 1)}
                      >
                        <ArrowDown aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={`Delete command pattern ${index + 1}`}
                        disabled={disabled}
                        onClick={() =>
                          updateShell({
                            ...shell,
                            rules: shell.rules.filter((_, ruleIndex) => ruleIndex !== index),
                          })
                        }
                      >
                        <Trash2 aria-hidden="true" />
                      </IconButton>
                    </div>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="type-label text-muted-foreground">
                No command rules. Every understood command uses the fallback.
              </p>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="justify-self-start pointer-coarse:h-11"
              disabled={disabled || shell.rules.length >= 100}
              onClick={() => {
                const rule = { pattern: '', action: 'ask' as const };
                focusRule.current = rule;
                updateShell({ ...shell, rules: [...shell.rules, rule] });
              }}
            >
              <Plus aria-hidden="true" /> Add command
            </Button>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="justify-self-start"
            disabled={disabled}
            onClick={() => updateShell(undefined)}
          >
            Remove shell commands from {permissionScopeLabels[scope]}
          </Button>
        </div>
      )}
    </section>
  );
}
