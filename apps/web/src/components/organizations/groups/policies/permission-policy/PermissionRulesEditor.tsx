import { useId, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Apple,
  Check,
  Grid2X2,
  GripVertical,
  Monitor,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { Button, type ButtonProps } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  getPermissionPatterns,
  getPermissionScope,
  movePermissionPattern,
  permissionScopeLabels as osLabels,
  permissionScopes as scopes,
  setPermissionPatterns,
  setPermissionScope,
  toolDefault,
  toolPatterns,
  updateToolRules,
  type AgentPermissionsDocument,
  type PatternRule as Rule,
  type PatternTarget,
  type PermissionDraftMetadata,
  type PermissionScope,
} from './permission-policy-json';

const secondaryIcon = 'text-muted-foreground hover:text-muted-foreground';
const controlCell = 'border-border border-l p-0 text-center';
const actions = ['ask', 'allow', 'deny'] as const;
const guardedActions = ['ask', 'deny'] as const;
const actionStyles = {
  ask: {
    label: 'Ask',
    icon: null,
    color:
      'hover:bg-status-warning-surface hover:text-status-warning data-[active=true]:bg-status-warning-surface data-[active=true]:text-status-warning',
  },
  allow: {
    label: 'Allow',
    icon: Check,
    color:
      'hover:bg-status-success-surface hover:text-status-success data-[active=true]:bg-status-success-surface data-[active=true]:text-status-success',
  },
  deny: {
    label: 'Deny',
    icon: X,
    color:
      'hover:bg-status-destructive-surface hover:text-status-destructive data-[active=true]:bg-status-destructive-surface data-[active=true]:text-status-destructive',
  },
} as const;
const toolList = [
  {
    keys: ['external_directory'],
    label: 'External Directory',
    description: 'Access files outside the current workspace.',
    pattern: 'path',
  },
  {
    keys: ['bash'],
    label: 'Bash',
    description: 'Run terminal commands, such as git status.',
    pattern: 'command',
  },
  {
    keys: ['read'],
    label: 'Read',
    description: 'Read files that match the specified path.',
    pattern: 'path',
  },
  {
    keys: ['edit'],
    label: 'Edit',
    description: 'Create and modify files, including patches and multi-file updates.',
    pattern: 'path',
  },
  {
    keys: ['glob'],
    label: 'Glob',
    description: 'Find files by a glob pattern, such as src/**/*.ts.',
  },
  { keys: ['grep'], label: 'Grep', description: 'Search file contents using regular expressions.' },
  { keys: ['list'], label: 'List', description: 'View files and folders within a directory.' },
  { keys: ['task'], label: 'Task', description: 'Launch specialized sub-agents.' },
  { keys: ['skill'], label: 'Skill', description: 'Load predefined skills by name.' },
  { keys: ['lsp'], label: 'LSP', description: 'Query language servers for code intelligence.' },
  {
    keys: ['todoread', 'todowrite'],
    label: 'Todoread / Todowrite',
    description: 'Read and update the internal task list.',
  },
  { keys: ['websearch'], label: 'Websearch', description: 'Search the web.' },
  { keys: ['webfetch'], label: 'Webfetch', description: 'Retrieve content from a URL.' },
  {
    keys: ['browser_open'],
    label: 'Browser Open',
    description: 'Open a page in the Integrated Browser, not browser automation.',
  },
  {
    keys: ['doom_loop'],
    label: 'Doom Loop',
    description: 'Handle repeated tool calls with identical input.',
  },
] satisfies ToolRow[];
type Action = (typeof actions)[number];
type ShellProfiles = NonNullable<AgentPermissionsDocument['shell']>;
type ToolRow = { keys: string[]; label: string; description: string; pattern?: 'path' | 'command' };
type PatternRow = { rule: Rule; os: PermissionScope; index: number };
type RuleDrag = {
  pointerId: number;
  row: PatternRow;
  startY: number;
  bounds: DOMRect;
  columns: string;
  portal: HTMLElement;
};

function Penguin({ className }: { className: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M7 10c0-5 2-8 5-8s5 3 5 8l3 6-2 2c0 2-2 3-6 3s-6-1-6-3l-2-2z" />
      <path d="M9 10l3 2 3-2-3-1zM10 7h.01M14 7h.01M6 18l-2 3h5m9-3 2 3h-5" />
    </svg>
  );
}

const osIcons = {
  all: { Icon: Monitor, color: 'text-muted-foreground' },
  linux: { Icon: Penguin, color: 'text-amber-400' },
  macos: { Icon: Apple, color: 'text-violet-400' },
  windows: { Icon: Grid2X2, color: 'text-sky-400' },
};

function OsIcon({ os, className }: { os: PermissionScope; className?: string }) {
  const { Icon, color } = osIcons[os];
  return <Icon aria-hidden="true" className={cn(color, className)} />;
}

function RuleIconButton({
  tooltip,
  className,
  ...props
}: Omit<ButtonProps, 'size' | 'variant' | 'type' | 'title'> & { tooltip: string }) {
  return (
    <Tooltip delayDuration={250} disableHoverableContent>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className={cn('disabled:pointer-events-auto', className)}
          {...props}
        />
      </TooltipTrigger>
      <TooltipContent
        sideOffset={5}
        className="pointer-events-none z-[80] [div[data-radix-popper-content-wrapper]:has(>_&)]:pointer-events-none"
      >
        {tooltip}
      </TooltipContent>
    </Tooltip>
  );
}

function OsCell({
  target,
  os,
  onOsChange,
  disabled,
}: {
  target: string;
  os: PermissionScope;
  onOsChange: (value: PermissionScope) => void;
  disabled: boolean;
}) {
  return (
    <TableCell className={controlCell}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <RuleIconButton
            aria-label={`Operating system for ${target}: ${osLabels[os]}`}
            tooltip={`Change operating system (${osLabels[os]})`}
            disabled={disabled}
          >
            <OsIcon os={os} />
          </RuleIconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="center" className="z-[70]">
          <DropdownMenuRadioGroup
            value={os}
            onValueChange={value => {
              const next = scopes.find(os => os === value);
              if (next && next !== os) onOsChange(next);
            }}
          >
            {scopes.map(os => (
              <DropdownMenuRadioItem key={os} value={os}>
                <OsIcon os={os} />
                {osLabels[os]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </TableCell>
  );
}

function OsFilter({
  value,
  disabled,
  onChange,
  id,
}: {
  value: PermissionScope;
  disabled: boolean;
  onChange: (value: PermissionScope) => void;
  id: string;
}) {
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={selected => {
        const option = scopes.find(option => option === selected);
        if (option !== undefined) onChange(option);
      }}
    >
      <SelectTrigger id={id} size="sm" className="w-full pointer-coarse:data-[size=sm]:h-11">
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="z-[70]">
        {scopes.map(option => (
          <SelectItem key={option} value={option}>
            <OsIcon os={option} />
            {osLabels[option]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function RuleActionIcon({ action }: { action: Action }) {
  const Icon = actionStyles[action].icon;
  return Icon ? (
    <Icon aria-hidden="true" className="size-4" />
  ) : (
    <span aria-hidden="true" className="text-base leading-none font-semibold">
      ?
    </span>
  );
}

function RuleActions<T extends Action>({
  target,
  value,
  options,
  unavailableHint,
  disabled,
  onChange,
}: {
  target: string;
  value: T | undefined;
  options: readonly T[];
  unavailableHint?: string;
  disabled: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={`Permission actions for ${target}`}
      className="flex justify-center"
    >
      {(unavailableHint ? actions : options).map(action => {
        const permitted = options.find(option => option === action);
        const { label, color } = actionStyles[action];
        return (
          <RuleIconButton
            key={action}
            className={cn('text-muted-foreground', permitted && color)}
            aria-label={`${label} ${target}`}
            aria-pressed={value === action}
            data-active={value === action}
            tooltip={permitted ? label : (unavailableHint ?? label)}
            disabled={disabled || !permitted}
            onClick={permitted ? () => onChange(permitted) : undefined}
          >
            <RuleActionIcon action={action} />
          </RuleIconButton>
        );
      })}
    </div>
  );
}

function DefaultRuleRow<T extends Action>({
  label,
  description,
  target,
  value,
  options,
  unavailableHint,
  disabled,
  onChange,
  onReset,
}: {
  label: string;
  description?: string;
  target: string;
  value: T | undefined;
  options: readonly T[];
  unavailableHint?: string;
  disabled: boolean;
  onChange: (value: T) => void;
  onReset?: () => void;
}) {
  return (
    <TableRow className="bg-muted/20 hover:bg-muted/20">
      <th
        scope="row"
        colSpan={2}
        className={cn('px-2 text-left', !description && 'font-mono text-sm font-medium')}
      >
        <div className="flex h-9 min-w-0 items-center gap-2 pointer-coarse:h-11">
          {description ? (
            <>
              <span className="type-label max-w-full shrink-0 truncate font-medium" title={label}>
                {label}
              </span>
              <span
                className="type-label text-muted-foreground min-w-0 truncate font-normal"
                title={description}
              >
                {description}
              </span>
            </>
          ) : (
            label
          )}
        </div>
      </th>
      <TableCell className={controlCell}>
        <RuleActions
          target={target}
          value={value}
          options={options}
          unavailableHint={unavailableHint}
          disabled={disabled}
          onChange={onChange}
        />
      </TableCell>
      <TableCell className={controlCell}>
        {onReset && (
          <RuleIconButton
            className={secondaryIcon}
            aria-label={`Reset ${target}`}
            tooltip={value === undefined ? 'No default to reset' : 'Reset default'}
            disabled={disabled || value === undefined}
            onClick={onReset}
          >
            <RotateCcw aria-hidden="true" />
          </RuleIconButton>
        )}
      </TableCell>
    </TableRow>
  );
}

function PermissionTable({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="border-border rounded-md border">
      <Table
        aria-label={`${name} rules`}
        className="table-fixed border-separate border-spacing-0 [&_tr:not(:last-child)>*]:border-b [&_tr:not(:last-child)>*]:border-border"
      >
        <colgroup>
          <col />
          <col className="w-10 pointer-coarse:w-[45px]" />
          <col className="w-26 pointer-coarse:w-[133px]" />
          <col className="w-10 pointer-coarse:w-[45px]" />
        </colgroup>
        <TableBody>{children}</TableBody>
      </Table>
    </div>
  );
}

function RuleDragOverlay({
  drag,
  offsetY,
  noun,
}: {
  drag: RuleDrag;
  offsetY: number;
  noun: string;
}) {
  const { rule, os } = drag.row;
  const { x, y, width, height } = drag.bounds;
  return createPortal(
    <div
      aria-hidden="true"
      data-rule-drag-overlay=""
      className="bg-surface-raised ring-border pointer-events-none fixed top-0 left-0 z-[80] grid rounded-sm shadow-lg ring-1 will-change-transform"
      style={{
        width,
        height,
        gridTemplateColumns: drag.columns,
        transform: `translate3d(${x}px, ${y + offsetY}px, 0)`,
      }}
    >
      <GripVertical className="text-muted-foreground absolute top-1/2 -left-4 size-4 -translate-y-1/2 pointer-coarse:left-0" />
      <span
        className={cn(
          'self-center truncate px-2 font-mono text-sm pointer-coarse:pl-8',
          !rule.pattern && 'text-muted-foreground'
        )}
      >
        {rule.pattern || `Enter a ${noun}`}
      </span>
      <div className="border-border grid place-items-center border-l">
        <OsIcon os={os} className="size-4" />
      </div>
      <div className="border-border flex items-center justify-center border-l">
        {actions.map(action => (
          <span
            key={action}
            data-active={action === rule.action}
            className={cn(
              'text-muted-foreground grid size-8 place-items-center rounded-md pointer-coarse:size-11',
              actionStyles[action].color
            )}
          >
            <RuleActionIcon action={action} />
          </span>
        ))}
      </div>
      <div className="border-border text-muted-foreground grid place-items-center border-l">
        <Trash2 className="size-4" />
      </div>
    </div>,
    drag.portal
  );
}

function RulesTable({
  name,
  noun,
  rules,
  order,
  ruleIdentities,
  children,
  filter,
  matchesRule,
  onChange,
  onOrderChange,
  onEdit,
  onMoveScope,
  disabled,
  addDisabled,
}: {
  name: string;
  noun: 'path' | 'command';
  rules: PatternRow[];
  order: Rule[];
  ruleIdentities: PermissionDraftMetadata['ruleIdentities'];
  children: ReactNode;
  filter: PermissionScope;
  matchesRule?: (rule: Rule) => boolean;
  onChange: (os: PermissionScope, rules: Rule[]) => void;
  onOrderChange: (order: Rule[]) => void;
  onEdit: (rule: Rule | null) => void;
  onMoveScope: (row: PatternRow, to: PermissionScope, toIndex: number) => void;
  disabled: boolean;
  addDisabled?: boolean;
}) {
  const inputToFocus = useRef<Rule | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  const drag = useRef<RuleDrag | null>(null);
  const [dragPreview, setDragPreview] = useState<{
    drag: RuleDrag;
    destination: PatternRow | null;
    offsetY: number;
  } | null>(null);
  const [reorderStatus, setReorderStatus] = useState('');
  // JSON orders rules within each scope; the table also keeps their order across scopes.
  const identity = (rule: Rule) => ruleIdentities.get(rule) ?? rule;
  const positions = new Map(order.map((rule, index) => [identity(rule), index]));
  const rulesByOs = Map.groupBy(rules, row => row.os);
  const nextIndexByOs = new Map<PermissionScope, number>();
  const rows = rules
    .toSorted(
      (a, b) =>
        (positions.get(identity(a.rule)) ?? order.length) -
        (positions.get(identity(b.rule)) ?? order.length)
    )
    .map(row => {
      const index = nextIndexByOs.get(row.os) ?? 0;
      nextIndexByOs.set(row.os, index + 1);
      return rulesByOs.get(row.os)?.[index] ?? row;
    });
  const scopedRows = rows
    .map((row, position) => ({ row, position }))
    .filter(({ row }) => filter === 'all' || row.os === filter);
  const sortableRows = Map.groupBy(
    scopedRows.filter(({ row }) => !matchesRule || matchesRule(row.rule)),
    ({ row }) => row.os
  );
  const rulesFor = (os: PermissionScope) => (rulesByOs.get(os) ?? []).map(row => row.rule);

  function reorderedScope(source: PatternRow, destination: PatternRow) {
    const next = [...(rulesByOs.get(source.os) ?? [])];
    next.splice(source.index, 1);
    next.splice(destination.index, 0, source);
    return next;
  }

  function previewOrder(source: PatternRow, destination: PatternRow) {
    const visible = reorderedScope(source, destination).filter(
      row => !matchesRule || matchesRule(row.rule)
    );
    return new Map(sortableRows.get(source.os)?.map(({ position }, i) => [position, visible[i]]));
  }

  const previewRows = dragPreview?.destination
    ? previewOrder(dragPreview.drag.row, dragPreview.destination)
    : null;

  function move(source: PatternRow, destination: PatternRow, handle: HTMLButtonElement) {
    const table = handle.closest('table');
    const position = rows.findIndex(row => row.rule === destination.rule);
    const next = reorderedScope(source, destination);
    onOrderChange(rows.map(row => (row.os === source.os ? next[row.index].rule : row.rule)));
    onChange(
      source.os,
      next.map(row => row.rule)
    );
    setReorderStatus(
      `${source.rule.pattern || 'Rule'} moved to position ${destination.index + 1} for ${osLabels[source.os]}.`
    );
    requestAnimationFrame(() =>
      table
        ?.querySelector<HTMLButtonElement>(
          `[data-rule-position="${position}"] [data-reorder-handle]`
        )
        ?.focus({ preventScroll: true })
    );
  }

  function targetAtPointer(event: PointerEvent<HTMLButtonElement>, source: PatternRow) {
    const handle = event.currentTarget;
    const table = handle.closest('table');
    if (!table || event.clientX < handle.getBoundingClientRect().left) return null;
    const x = Math.max(table.getBoundingClientRect().left + 1, event.clientX);
    const target = handle.ownerDocument
      .elementFromPoint(x, event.clientY)
      ?.closest('tr[data-rule-position]');
    if (!target || target.closest('table') !== table) return null;
    const row = rows[Number(target.getAttribute('data-rule-position'))];
    return row?.os === source.os && row.rule !== source.rule ? row : null;
  }

  function clearDrag() {
    drag.current = null;
    setDragPreview(null);
  }

  function finishDrag(event: PointerEvent<HTMLButtonElement>, drop: boolean) {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    clearDrag();
    if (!drop || disabled || Math.abs(event.clientY - active.startY) < 4) return;
    const destination = targetAtPointer(event, active.row);
    if (destination) move(active.row, destination, event.currentTarget);
  }

  function change(row: PatternRow, nextRule: Rule) {
    onOrderChange(rows.map(({ rule }) => (rule === row.rule ? nextRule : rule)));
    onEdit(nextRule);
    onChange(
      row.os,
      rulesFor(row.os).map((item, i) => (i === row.index ? nextRule : item))
    );
  }

  return (
    <div className="mt-2 grid min-w-0 gap-1">
      <PermissionTable name={name}>
        {children}
        {scopedRows.map(({ row: slot, position }, index) => {
          // Keep the captured handle in its original DOM slot while its row moves visually.
          const row = previewRows?.get(position) ?? slot;
          const { rule, os, index: osIndex } = row;
          if (matchesRule && !matchesRule(slot.rule)) return null;
          const siblings = sortableRows.get(os) ?? [];
          const canReorder = !disabled && siblings.length > 1;
          const target = `pattern ${index + 1} for ${name}`;
          return (
            <TableRow
              key={position}
              data-rule-position={position}
              className={cn('group/rule', dragPreview?.drag.row.rule === rule && 'opacity-0')}
            >
              <TableCell className="has-[input:focus]:outline-ring relative p-0 has-[input:focus]:z-10 has-[input:focus]:outline">
                {canReorder && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className={cn(
                      secondaryIcon,
                      'absolute top-1/2 right-full z-1 w-5 -translate-y-1/2 touch-none cursor-grab opacity-0 hover:bg-transparent focus-visible:ring-0 focus-visible:[&_svg]:text-foreground group-hover/rule:opacity-100 group-focus-within/rule:opacity-100 active:cursor-grabbing pointer-coarse:right-auto pointer-coarse:left-0 pointer-coarse:-translate-x-4 pointer-coarse:opacity-100'
                    )}
                    data-reorder-handle
                    aria-label={`Reorder ${target}`}
                    aria-keyshortcuts="ArrowUp ArrowDown"
                    onPointerDown={event => {
                      if (!event.isPrimary || event.button !== 0) return;
                      const handle = event.currentTarget;
                      const tableRow = handle.closest('tr');
                      if (!tableRow) return;
                      handle.focus({ preventScroll: true });
                      handle.setPointerCapture(event.pointerId);
                      drag.current = {
                        pointerId: event.pointerId,
                        row,
                        startY: event.clientY,
                        bounds: tableRow.getBoundingClientRect(),
                        columns: Array.from(
                          tableRow.cells,
                          cell => `${cell.getBoundingClientRect().width}px`
                        ).join(' '),
                        portal: handle.ownerDocument.body,
                      };
                    }}
                    onPointerMove={event => {
                      const active = drag.current;
                      if (active?.pointerId !== event.pointerId) return;
                      const offsetY = event.clientY - active.startY;
                      const destination = targetAtPointer(event, active.row);
                      setDragPreview(previous =>
                        !previous && Math.abs(offsetY) < 4
                          ? null
                          : { drag: active, destination, offsetY }
                      );
                    }}
                    onPointerUp={event => finishDrag(event, true)}
                    onPointerCancel={event => finishDrag(event, false)}
                    onLostPointerCapture={event => finishDrag(event, false)}
                    onKeyDown={event => {
                      if (drag.current) {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          const { pointerId } = drag.current;
                          clearDrag();
                          event.currentTarget.releasePointerCapture(pointerId);
                        }
                        return;
                      }
                      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                      event.preventDefault();
                      const from = siblings.findIndex(item => item.row === row);
                      const to = siblings[from + (event.key === 'ArrowUp' ? -1 : 1)];
                      if (!to) return;
                      move(row, to.row, event.currentTarget);
                    }}
                  >
                    <GripVertical aria-hidden="true" />
                  </Button>
                )}
                <Input
                  ref={element => {
                    if (element && inputToFocus.current === rule) {
                      inputToFocus.current = null;
                      element.focus();
                    }
                  }}
                  aria-label={`Pattern ${index + 1} for ${name}`}
                  className={cn(
                    'h-9 min-w-0 rounded-none border-0 bg-transparent px-2 font-mono focus-visible:ring-0 pointer-coarse:h-11',
                    canReorder && 'pointer-coarse:pl-8'
                  )}
                  value={rule.pattern}
                  placeholder={`Enter a ${noun}`}
                  maxLength={512}
                  spellCheck={false}
                  disabled={disabled}
                  aria-invalid={!rule.pattern.trim()}
                  onKeyDown={event => {
                    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    event.currentTarget.blur();
                  }}
                  onChange={event => change(row, { ...rule, pattern: event.target.value })}
                />
              </TableCell>
              <OsCell
                target={target}
                os={os}
                disabled={disabled}
                onOsChange={destination => {
                  onOrderChange(rows.map(row => row.rule));
                  onMoveScope(
                    row,
                    destination,
                    rows.slice(0, position).filter(row => row.os === destination).length
                  );
                }}
              />
              <TableCell className={controlCell}>
                <RuleActions
                  target={target}
                  value={rule.action}
                  options={actions}
                  disabled={disabled}
                  onChange={action => change(row, { ...rule, action })}
                />
              </TableCell>
              <TableCell className={controlCell}>
                <RuleIconButton
                  className={secondaryIcon}
                  aria-label={`Delete ${target}`}
                  tooltip={`Delete ${noun}`}
                  disabled={disabled}
                  onClick={() => {
                    add.current?.focus();
                    onOrderChange(rows.filter(item => item !== row).map(item => item.rule));
                    onEdit(null);
                    onChange(
                      os,
                      rulesFor(os).filter((_, i) => i !== osIndex)
                    );
                  }}
                >
                  <Trash2 aria-hidden="true" />
                </RuleIconButton>
              </TableCell>
            </TableRow>
          );
        })}
      </PermissionTable>
      {dragPreview && (
        <RuleDragOverlay drag={dragPreview.drag} offsetY={dragPreview.offsetY} noun={noun} />
      )}
      <span aria-live="polite" className="sr-only">
        {reorderStatus}
      </span>
      {scopedRows.length > 1 && (
        <p className="type-label text-muted-foreground px-2">
          Within each OS scope, the last matching rule wins.
        </p>
      )}
      {!matchesRule && filter === 'all' && (
        <Button
          ref={add}
          type="button"
          variant="outline"
          size="sm"
          className="mt-1 justify-self-start pointer-coarse:h-11"
          disabled={disabled || addDisabled || rulesFor('all').length >= 100}
          onClick={() => {
            const rule: Rule = { pattern: '', action: 'ask' };
            inputToFocus.current = rule;
            onOrderChange([...rows.map(row => row.rule), rule]);
            onChange('all', [...rulesFor('all'), rule]);
          }}
        >
          <Plus aria-hidden="true" /> Add {noun}
        </Button>
      )}
    </div>
  );
}

export function PermissionRulesEditor({
  document,
  filter,
  onFilterChange,
  disabled,
  metadata: { ruleIdentities, implicitShellProfiles },
  onChange,
}: {
  document: AgentPermissionsDocument;
  filter: PermissionScope;
  onFilterChange: (os: PermissionScope) => void;
  disabled: boolean;
  metadata: PermissionDraftMetadata;
  onChange: (document: AgentPermissionsDocument) => void;
}) {
  const id = useId();
  const searchInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  const [editedPattern, setEditedPattern] = useState<Rule | null>(null);
  const [patternOrder, setPatternOrder] = useState<Record<string, Rule[]>>({});
  const [moveError, setMoveError] = useState<string | null>(null);
  const common = getPermissionScope(document, 'all');
  const scoped = scopes.map(os => ({ os, scope: getPermissionScope(document, os) }));
  const visibleScopes = scoped.filter(
    ({ os }) => filter === 'all' || os === 'all' || os === filter
  );
  const query = search.trim().toLowerCase();
  const matches = (...values: (string | undefined)[]) =>
    !query || values.some(value => value?.toLowerCase().includes(query));
  const rows = toolList.flatMap(row => {
    if (
      row.keys.length === 1 ||
      scoped.every(({ scope }) =>
        row.keys.every(
          key =>
            typeof scope.tools?.[key] !== 'object' &&
            scope.tools?.[key] === scope.tools?.[row.keys[0]]
        )
      )
    )
      return [row];
    return row.keys.map(key => ({
      ...row,
      keys: [key],
      label: key === 'todoread' ? 'Todoread' : 'Todowrite',
    }));
  });

  function scopedLabel(label: string, os: PermissionScope) {
    return os === 'all' ? label : `${label} (${osLabels[os]})`;
  }

  function exceedsToolLimit(keys: string[], scope: typeof common) {
    const tools = scope.tools ?? {};
    return Object.keys(tools).length + keys.filter(key => !Object.hasOwn(tools, key)).length > 100;
  }

  function update(os: PermissionScope, next: typeof common) {
    setMoveError(null);
    onChange(setPermissionScope(document, os, next));
  }

  function selectFilter(value: PermissionScope) {
    setMoveError(null);
    setEditedPattern(null);
    onFilterChange(value);
  }

  function reconcileShellProfile(
    before: typeof common,
    after: typeof common,
    shell: keyof ShellProfiles
  ) {
    const profile = after.shell?.[shell];
    if (!profile) return after;
    const previous = before.shell?.[shell];
    const inheritedEmptyShell = previous && implicitShellProfiles.get(previous);
    if (previous && inheritedEmptyShell === undefined) return after;

    const originalProfiles = [before.shell?.bash, before.shell?.powershell];
    const keepEmptyShell =
      inheritedEmptyShell ??
      (before.shell !== undefined &&
        (originalProfiles.every(profile => !profile) ||
          originalProfiles.some(profile => profile && implicitShellProfiles.get(profile))));
    if (profile.rules.length) {
      implicitShellProfiles.set(profile, keepEmptyShell);
      return after;
    }

    const remaining = { ...after.shell };
    delete remaining[shell];
    return {
      ...after,
      shell: remaining.bash || remaining.powershell || keepEmptyShell ? remaining : undefined,
    };
  }

  function movePattern(
    target: PatternTarget,
    row: PatternRow,
    to: PermissionScope,
    toIndex: number
  ) {
    const moved = movePermissionPattern(document, row.os, to, target, row.index, toIndex);
    if (!moved.ok) {
      setMoveError(moved.error);
      return;
    }
    setMoveError(null);
    let next = moved.value;
    if (target.kind === 'shell') {
      for (const os of [row.os, to]) {
        next = setPermissionScope(
          next,
          os,
          reconcileShellProfile(
            getPermissionScope(document, os),
            getPermissionScope(next, os),
            target.shell
          )
        );
      }
    }
    onChange(next);
    if (filter !== 'all')
      requestAnimationFrame(() => searchInput.current?.focus({ preventScroll: true }));
  }

  function setToolDefaults(os: PermissionScope, keys: string[], action: Action | undefined) {
    const scope = getPermissionScope(document, os);
    let next = scope.tools ?? {};
    for (const key of keys) {
      next = updateToolRules(next, key, toolPatterns(next[key]), action);
    }
    update(os, { ...scope, tools: next });
  }

  function setPatterns(os: PermissionScope, target: PatternTarget, rules: Rule[]) {
    const before = getPermissionScope(document, os);
    const after = setPermissionPatterns(before, target, rules);
    update(
      os,
      target.kind === 'shell' ? reconcileShellProfile(before, after, target.shell) : after
    );
  }

  function patternRows(target: PatternTarget): PatternRow[] {
    return scoped.flatMap(({ os, scope }) =>
      getPermissionPatterns(scope, target).map((rule, index) => ({ rule, os, index }))
    );
  }

  function patternMatches(...labels: (string | undefined)[]) {
    return matches(...labels)
      ? undefined
      : (rule: Rule) => editedPattern === rule || matches(rule.pattern, rule.action);
  }

  function editPattern(rule: Rule | null) {
    if (!rule && (query || filter !== 'all')) searchInput.current?.focus({ preventScroll: true });
    setEditedPattern(rule);
  }

  function includesMatch(rules: PatternRow[], matchesRule: ((rule: Rule) => boolean) | undefined) {
    return (
      !matchesRule ||
      rules.some(row => (filter === 'all' || row.os === filter) && matchesRule(row.rule))
    );
  }

  function toolDefaults({ keys, label, description, pattern }: ToolRow) {
    const key = keys[0];
    if (key === 'bash') return [bashDefault()];
    return visibleScopes.map(({ os, scope }) => {
      const fallback = toolDefault(scope.tools?.[key]);
      if (os !== 'all' && !fallback) return null;
      if (!pattern && !matches(...keys, label, description, fallback, osLabels[os])) return null;
      return (
        <DefaultRuleRow
          key={`${key}:${os}`}
          label={scopedLabel(pattern ? `All ${pattern}s (*)` : label, os)}
          description={pattern ? undefined : description}
          target={scopedLabel(`default for ${key}`, os)}
          value={fallback}
          options={actions}
          disabled={disabled || exceedsToolLimit(keys, scope)}
          onChange={action => setToolDefaults(os, keys, action)}
          onReset={() => setToolDefaults(os, keys, undefined)}
        />
      );
    });
  }

  function bashDefault() {
    const profile = common.shell?.bash;
    return (
      <DefaultRuleRow
        key="bash:all"
        label="All commands (*)"
        target="default for Bash"
        value={profile?.fallback}
        options={guardedActions}
        unavailableHint="Allow is only available for individual Bash commands"
        disabled={disabled}
        onChange={fallback =>
          update('all', {
            ...common,
            shell: { ...common.shell, bash: { rules: profile?.rules ?? [], fallback } },
          })
        }
        onReset={
          profile?.rules.length
            ? undefined
            : () =>
                update('all', {
                  ...common,
                  shell: common.shell?.powershell
                    ? { powershell: common.shell.powershell }
                    : undefined,
                })
        }
      />
    );
  }

  function renderPatternTool(tool: ToolRow) {
    const { keys, label, description, pattern } = tool;
    if (!pattern) return null;
    const key = keys[0];
    const target: PatternTarget =
      key === 'bash' ? { kind: 'shell', shell: 'bash' } : { kind: 'tool', key };
    const rules = patternRows(target);
    const filterRule = patternMatches(
      ...keys,
      label,
      description,
      ...(key === 'bash'
        ? [common.shell?.bash?.fallback]
        : visibleScopes.map(({ scope }) => toolDefault(scope.tools?.[key])))
    );
    if (!includesMatch(rules, filterRule)) return null;
    return (
      <div key={key} role="group" aria-label={`Tool ${key}`} className="py-4">
        <div className="grid min-w-0 gap-1">
          <h3 className="type-body font-medium">{label}</h3>
          <p className="type-label text-muted-foreground">{description}</p>
        </div>
        <RulesTable
          name={key}
          noun={pattern}
          rules={rules}
          order={patternOrder[`tool:${key}`] ?? []}
          ruleIdentities={ruleIdentities}
          filter={filter}
          matchesRule={filterRule}
          disabled={disabled}
          addDisabled={key !== 'bash' && exceedsToolLimit([key], common)}
          onEdit={editPattern}
          onOrderChange={order =>
            setPatternOrder(current => ({ ...current, [`tool:${key}`]: order }))
          }
          onChange={(os, rules) => setPatterns(os, target, rules)}
          onMoveScope={(row, to, index) => movePattern(target, row, to, index)}
        >
          {toolDefaults(tool)}
        </RulesTable>
        {key === 'bash' && filter === 'all' && (
          <p className="type-label text-muted-foreground">
            {common.shell?.bash
              ? 'Commands that match no rule use All commands. Shells without a profile, such as PowerShell or zsh, are denied.'
              : 'Setting All commands or adding a command enables a Bash profile. Shells without a profile are then denied.'}
          </p>
        )}
      </div>
    );
  }

  const visiblePatternTools = rows.map(renderPatternTool).filter(row => row !== null);
  const visibleToolDefaults = rows
    .filter(row => !row.pattern)
    .flatMap(toolDefaults)
    .filter(row => row !== null);
  const powerShellTarget = { kind: 'shell', shell: 'powershell' } as const;
  const powerShellProfile = common.shell?.powershell;
  const powerShellRules = patternRows(powerShellTarget);
  const powershellMatches = patternMatches('powershell commands', powerShellProfile?.fallback);
  const showPowerShell = includesMatch(powerShellRules, powershellMatches);
  const showUnrestricted = matches('unrestricted mode', common.unrestricted_mode);
  const hasUnrestrictedOverrides = scoped.some(
    ({ os, scope }) => os !== 'all' && scope.unrestricted_mode !== undefined
  );

  return (
    <div className="grid min-w-0 gap-4">
      <div className="bg-surface-raised sticky top-0 z-10 -my-2 grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 py-2">
        <div className="relative min-w-0">
          <Label htmlFor={`${id}-search`} className="sr-only">
            Search rules
          </Label>
          <Search
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2"
            aria-hidden="true"
          />
          <Input
            ref={searchInput}
            id={`${id}-search`}
            type="search"
            className="h-8 pl-8 pointer-coarse:h-11"
            placeholder="Tool, pattern, or action"
            value={search}
            onChange={event => {
              setSearch(event.target.value);
              setEditedPattern(null);
            }}
          />
        </div>
        <div>
          <Label htmlFor={`${id}-os`} className="sr-only">
            Operating system
          </Label>
          <OsFilter id={`${id}-os`} value={filter} disabled={disabled} onChange={selectFilter} />
        </div>
        <p className="type-label text-muted-foreground col-span-full">
          {filter === 'all'
            ? 'Showing rules for every OS. Use a pattern’s OS icon to change where it applies.'
            : `Showing ${osLabels[filter]} patterns and common defaults. Choose All OS to see all patterns or add one.`}
        </p>
        {moveError && (
          <p role="alert" className="type-label text-status-destructive col-span-full">
            {moveError}
          </p>
        )}
      </div>

      {visiblePatternTools.length > 0 && (
        <section aria-label="Built-in permissions">{visiblePatternTools}</section>
      )}

      {visibleToolDefaults.length > 0 && (
        <section className="grid gap-2" aria-labelledby={`${id}-tools`}>
          <h3 id={`${id}-tools`} className="type-body font-medium">
            Tools
          </h3>
          <PermissionTable name="Tool permissions">{visibleToolDefaults}</PermissionTable>
        </section>
      )}

      {(showPowerShell || showUnrestricted) && (
        <section aria-labelledby={`${id}-additional`}>
          <h3 id={`${id}-additional`} className="type-label text-muted-foreground mb-1 font-medium">
            Additional controls
          </h3>
          {showPowerShell && (
            <div role="group" aria-label="PowerShell" className="py-4">
              <h4 className="type-body font-medium">PowerShell</h4>
              <p className="type-label text-muted-foreground mt-1">
                Set rules for PowerShell commands. Commands that match no rule use All commands.
                Shells without a profile are denied when shell rules are set.
              </p>
              <RulesTable
                name="PowerShell"
                noun="command"
                rules={powerShellRules}
                order={patternOrder['shell:powershell'] ?? []}
                ruleIdentities={ruleIdentities}
                filter={filter}
                matchesRule={powershellMatches}
                disabled={disabled}
                onEdit={editPattern}
                onOrderChange={order =>
                  setPatternOrder(current => ({ ...current, 'shell:powershell': order }))
                }
                onChange={(os, rules) => setPatterns(os, powerShellTarget, rules)}
                onMoveScope={(row, to, index) => movePattern(powerShellTarget, row, to, index)}
              >
                <DefaultRuleRow
                  label="All commands (*)"
                  target="default for PowerShell"
                  value={powerShellProfile?.fallback}
                  options={guardedActions}
                  unavailableHint="Allow is only available for individual PowerShell commands"
                  disabled={disabled}
                  onChange={fallback =>
                    update('all', {
                      ...common,
                      shell: {
                        ...common.shell,
                        powershell: { rules: powerShellProfile?.rules ?? [], fallback },
                      },
                    })
                  }
                  onReset={
                    powerShellProfile?.rules.length
                      ? undefined
                      : () =>
                          update('all', {
                            ...common,
                            shell: common.shell?.bash ? { bash: common.shell.bash } : undefined,
                          })
                  }
                />
              </RulesTable>
              {visibleScopes.map(({ os, scope }) =>
                scope.shell && !scope.shell.bash && !scope.shell.powershell ? (
                  <Button
                    key={os}
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    onClick={() => update(os, { ...scope, shell: undefined })}
                  >
                    {scopedLabel('Remove empty shell restriction', os)}
                  </Button>
                ) : null
              )}
            </div>
          )}
          {showUnrestricted && (
            <div className="flex items-center justify-between gap-4 py-4">
              <div className="grid min-w-0 gap-1">
                <Label htmlFor={`${id}-unrestricted`} className="type-body font-medium">
                  Unrestricted mode
                </Label>
                <p
                  id={`${id}-unrestricted-description`}
                  className="type-label text-muted-foreground"
                >
                  Allow members to use unrestricted mode.
                  {common.unrestricted_mode === undefined && ' No default is set in this policy.'}
                  {hasUnrestrictedOverrides && ' OS-specific settings are in Raw JSON.'}
                </p>
              </div>
              <Switch
                id={`${id}-unrestricted`}
                aria-describedby={`${id}-unrestricted-description`}
                checked={common.unrestricted_mode === 'allow'}
                disabled={disabled}
                onCheckedChange={checked =>
                  update('all', { ...common, unrestricted_mode: checked ? 'allow' : 'deny' })
                }
              />
            </div>
          )}
        </section>
      )}

      {query &&
        !visiblePatternTools.length &&
        !visibleToolDefaults.length &&
        !showPowerShell &&
        !showUnrestricted && (
          <p role="status" className="type-label text-muted-foreground py-4">
            No rules match your search in {osLabels[filter]}.
          </p>
        )}
    </div>
  );
}
