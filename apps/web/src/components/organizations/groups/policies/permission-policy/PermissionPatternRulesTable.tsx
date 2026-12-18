import { useRef, useState, type PointerEvent, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import {
  Apple,
  Check,
  Grid2X2,
  GripVertical,
  Info,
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
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import {
  permissionScopeLabels as osLabels,
  permissionScopes as scopes,
  type PermissionScope,
  type V2ShellRule as Rule,
} from './permission-policy-json';

const secondaryIcon = 'text-muted-foreground hover:text-muted-foreground';
const controlCell = 'border-border border-l p-0 text-center';
export const permissionActions = ['ask', 'allow', 'deny'] as const;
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
type Action = (typeof permissionActions)[number];
export type PatternRule = { pattern: string; action: Action };
export type PermissionPatternRow<RuleType extends PatternRule = Rule> = {
  rule: RuleType;
  os: PermissionScope;
  index: number;
};
type RuleDrag<RuleType extends PatternRule = Rule> = {
  pointerId: number;
  row: PermissionPatternRow<RuleType>;
  startY: number;
  bounds: DOMRect;
  columns: string;
  portal: HTMLElement;
};

export type PermissionRuleSecondaryField<RuleType extends PatternRule> = {
  label: string;
  placeholder: string;
  value: (rule: RuleType) => string;
  update: (rule: RuleType, value: string) => RuleType;
  invalid?: (rule: RuleType) => boolean;
  render?: (options: {
    rule: RuleType;
    disabled: boolean;
    label: string;
    onChange: (rule: RuleType) => void;
  }) => ReactNode;
};

export type PermissionRuleHeaders = {
  pattern: ReactNode;
  secondary?: ReactNode;
  os: ReactNode;
  action: ReactNode;
};

export function PermissionColumnHeader({
  label,
  children,
  align = 'start',
}: {
  label: string;
  children: ReactNode;
  align?: 'start' | 'center';
}) {
  return (
    <div className={cn('flex items-center gap-1', align === 'center' && 'justify-center')}>
      <span>{label}</span>
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`About ${label}`}
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex size-5 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-[3px]"
          >
            <Info aria-hidden="true" className="size-3.5" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align={align}
          className="z-[80] grid gap-2 text-xs whitespace-normal normal-case"
        >
          {children}
        </PopoverContent>
      </Popover>
    </div>
  );
}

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

export function OsFilter({
  value,
  disabled,
  onChange,
  id,
  triggerRef,
}: {
  value: PermissionScope;
  disabled: boolean;
  onChange: (value: PermissionScope) => void;
  id: string;
  triggerRef?: Ref<HTMLButtonElement>;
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
      <SelectTrigger
        ref={triggerRef}
        id={id}
        size="sm"
        className="w-full pointer-coarse:data-[size=sm]:h-11"
      >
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

export function PermissionRulesToolbar({
  id,
  search,
  scope,
  disabled,
  searchRef,
  scopeTriggerRef,
  action,
  error,
  onSearchChange,
  onScopeChange,
}: {
  id: string;
  search: string;
  scope: PermissionScope;
  disabled: boolean;
  searchRef?: Ref<HTMLInputElement>;
  scopeTriggerRef?: Ref<HTMLButtonElement>;
  action?: ReactNode;
  error?: string | null;
  onSearchChange: (value: string) => void;
  onScopeChange: (scope: PermissionScope) => void;
}) {
  return (
    <div className="bg-surface-raised sticky top-0 z-10 -my-2 grid grid-cols-[minmax(0,1fr)_auto_auto] items-end gap-2 py-2">
      <div className="relative min-w-0">
        <Label htmlFor={`${id}-search`} className="sr-only">
          Search rules
        </Label>
        <Search
          aria-hidden="true"
          className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2"
        />
        <Input
          ref={searchRef}
          id={`${id}-search`}
          type="search"
          className="h-8 pl-8 pointer-coarse:h-11"
          placeholder="Search by tool, pattern, or action"
          value={search}
          onChange={event => onSearchChange(event.target.value)}
        />
      </div>
      <div>
        <Label htmlFor={`${id}-os`} className="sr-only">
          Operating system
        </Label>
        <OsFilter
          id={`${id}-os`}
          value={scope}
          disabled={disabled}
          triggerRef={scopeTriggerRef}
          onChange={onScopeChange}
        />
      </div>
      {action}
      {error && (
        <p role="alert" className="type-label text-status-destructive col-span-full">
          {error}
        </p>
      )}
    </div>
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
      {(unavailableHint ? permissionActions : options).map(action => {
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

export function DefaultRuleRow<T extends Action>({
  label,
  description,
  target,
  value,
  options,
  unavailableHint,
  disabled,
  onChange,
  onReset,
  onRemove,
  resetDisabled,
  resetTooltip,
  labelColumnSpan = 2,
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
  onRemove?: () => void;
  resetDisabled?: boolean;
  resetTooltip?: string;
  labelColumnSpan?: number;
}) {
  return (
    <TableRow className="bg-muted/20">
      <th
        scope="row"
        colSpan={labelColumnSpan}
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
        {onRemove ? (
          <RuleIconButton
            className={secondaryIcon}
            aria-label={`Remove ${target}`}
            tooltip={`Remove ${target}`}
            disabled={disabled}
            onClick={onRemove}
          >
            <Trash2 aria-hidden="true" />
          </RuleIconButton>
        ) : (
          onReset && (
            <RuleIconButton
              className={secondaryIcon}
              aria-label={`Reset ${target}`}
              tooltip={
                resetTooltip ?? (value === undefined ? 'No default to reset' : 'Reset default')
              }
              disabled={disabled || resetDisabled || value === undefined}
              onClick={onReset}
            >
              <RotateCcw aria-hidden="true" />
            </RuleIconButton>
          )
        )}
      </TableCell>
    </TableRow>
  );
}

export function PermissionTable({
  name,
  children,
  header,
  secondaryColumn = false,
  embedded = false,
  bottomBorder = false,
}: {
  name: string;
  children: ReactNode;
  header?: ReactNode;
  secondaryColumn?: boolean;
  embedded?: boolean;
  bottomBorder?: boolean;
}) {
  return (
    <div
      className={cn(
        embedded ? bottomBorder && 'border-border border-b' : 'border-border rounded-md border',
        secondaryColumn && 'overflow-x-auto'
      )}
    >
      <Table
        aria-label={`${name} rules`}
        className={cn(
          'table-fixed border-separate border-spacing-0 [&_tr:not(:last-child)>*]:border-b [&_tr:not(:last-child)>*]:border-border',
          secondaryColumn && 'min-w-[42rem]'
        )}
      >
        <colgroup>
          <col />
          {secondaryColumn && <col className="w-[38%]" />}
          <col className="w-10 pointer-coarse:w-[45px]" />
          <col className="w-26 pointer-coarse:w-[133px]" />
          <col className="w-10 pointer-coarse:w-[45px]" />
        </colgroup>
        {header && <TableHeader>{header}</TableHeader>}
        <TableBody>{children}</TableBody>
      </Table>
    </div>
  );
}

function RuleDragOverlay<RuleType extends PatternRule>({
  drag,
  offsetY,
  patternPlaceholder,
  secondaryField,
}: {
  drag: RuleDrag<RuleType>;
  offsetY: number;
  patternPlaceholder: string;
  secondaryField?: PermissionRuleSecondaryField<RuleType>;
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
      <GripVertical
        className={cn(
          'text-muted-foreground absolute top-1/2 size-4 -translate-y-1/2',
          secondaryField ? 'left-2 pointer-coarse:left-3.5' : '-left-4 pointer-coarse:left-0'
        )}
      />
      <span
        className={cn(
          'self-center truncate px-2 font-mono text-sm',
          secondaryField ? 'pl-8 pointer-coarse:pl-11' : 'pointer-coarse:pl-8',
          !rule.pattern && 'text-muted-foreground'
        )}
      >
        {rule.pattern || patternPlaceholder}
      </span>
      {secondaryField && (
        <span className="border-border text-muted-foreground self-center truncate border-l px-2 font-mono text-sm">
          {secondaryField.value(rule) || secondaryField.placeholder}
        </span>
      )}
      <div className="border-border grid place-items-center border-l">
        <OsIcon os={os} className="size-4" />
      </div>
      <div className="border-border flex items-center justify-center border-l">
        {permissionActions.map(action => (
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

export function PermissionPatternRulesTable<RuleType extends PatternRule>({
  name,
  noun,
  patternPlaceholder = `Enter a ${noun}`,
  addLabel = `Add ${noun}`,
  createRule,
  headers,
  secondaryField,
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
  addScope = filter,
  embedded = false,
}: {
  name: string;
  noun: string;
  patternPlaceholder?: string;
  addLabel?: string;
  createRule: () => RuleType;
  headers?: PermissionRuleHeaders;
  secondaryField?: PermissionRuleSecondaryField<RuleType>;
  rules: PermissionPatternRow<RuleType>[];
  order: RuleType[];
  ruleIdentities?: WeakMap<RuleType, RuleType>;
  children: ReactNode;
  filter: PermissionScope;
  matchesRule?: (rule: RuleType) => boolean;
  onChange: (os: PermissionScope, rules: RuleType[]) => void;
  onOrderChange: (order: RuleType[]) => void;
  onEdit?: (rule: RuleType | null) => void;
  onMoveScope: (row: PermissionPatternRow<RuleType>, to: PermissionScope, toIndex: number) => void;
  disabled: boolean;
  addDisabled?: boolean;
  addScope?: PermissionScope;
  embedded?: boolean;
}) {
  const inputToFocus = useRef<RuleType | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  const drag = useRef<RuleDrag<RuleType> | null>(null);
  const [dragPreview, setDragPreview] = useState<{
    drag: RuleDrag<RuleType>;
    destination: PermissionPatternRow<RuleType> | null;
    offsetY: number;
  } | null>(null);
  const [reorderStatus, setReorderStatus] = useState('');
  const identity = (rule: RuleType) => ruleIdentities?.get(rule) ?? rule;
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

  function reorderedScope(
    source: PermissionPatternRow<RuleType>,
    destination: PermissionPatternRow<RuleType>
  ) {
    const next = [...(rulesByOs.get(source.os) ?? [])];
    next.splice(source.index, 1);
    next.splice(destination.index, 0, source);
    return next;
  }

  function previewOrder(
    source: PermissionPatternRow<RuleType>,
    destination: PermissionPatternRow<RuleType>
  ) {
    const visible = reorderedScope(source, destination).filter(
      row => !matchesRule || matchesRule(row.rule)
    );
    return new Map(sortableRows.get(source.os)?.map(({ position }, i) => [position, visible[i]]));
  }

  const previewRows = dragPreview?.destination
    ? previewOrder(dragPreview.drag.row, dragPreview.destination)
    : null;

  function move(
    source: PermissionPatternRow<RuleType>,
    destination: PermissionPatternRow<RuleType>,
    handle: HTMLButtonElement
  ) {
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

  function targetAtPointer(
    event: PointerEvent<HTMLButtonElement>,
    source: PermissionPatternRow<RuleType>
  ) {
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

  function change(row: PermissionPatternRow<RuleType>, nextRule: RuleType) {
    onOrderChange(rows.map(({ rule }) => (rule === row.rule ? nextRule : rule)));
    onEdit?.(nextRule);
    onChange(
      row.os,
      rulesFor(row.os).map((item, i) => (i === row.index ? nextRule : item))
    );
  }

  const tableHeader = headers ? (
    <TableRow className="h-9 hover:bg-transparent [&>th]:border-b [&>th]:border-border">
      <TableHead className="h-9 px-2">{headers.pattern}</TableHead>
      {secondaryField && (
        <TableHead className="border-border h-9 border-l px-2">{headers.secondary}</TableHead>
      )}
      <TableHead className={cn(controlCell, 'h-9 px-1')}>{headers.os}</TableHead>
      <TableHead className={cn(controlCell, 'h-9 px-1')}>{headers.action}</TableHead>
      <TableHead className={cn(controlCell, 'h-9')}>
        <span className="sr-only">Rule controls</span>
      </TableHead>
    </TableRow>
  ) : undefined;

  return (
    <div className={cn('grid min-w-0', embedded ? 'gap-0' : 'mt-2 gap-1')}>
      <PermissionTable
        name={name}
        header={tableHeader}
        secondaryColumn={!!secondaryField}
        embedded={embedded}
        bottomBorder={embedded && !matchesRule}
      >
        {children}
        {scopedRows.map(({ row: slot, position }, index) => {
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
              <TableCell className="relative p-0 has-[input:focus]:z-10 has-[input:focus]:ring-1 has-[input:focus]:ring-ring has-[input:focus]:ring-inset">
                {canReorder && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className={cn(
                      secondaryIcon,
                      'absolute top-1/2 z-1 -translate-y-1/2 touch-none cursor-grab opacity-0 hover:bg-transparent focus-visible:ring-0 focus-visible:[&_svg]:text-foreground group-hover/rule:opacity-100 group-focus-within/rule:opacity-100 active:cursor-grabbing pointer-coarse:opacity-100',
                      secondaryField
                        ? 'left-0'
                        : 'right-full w-5 pointer-coarse:right-auto pointer-coarse:left-0 pointer-coarse:-translate-x-4'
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
                    canReorder &&
                      (secondaryField ? 'pl-8 pointer-coarse:pl-11' : 'pointer-coarse:pl-8')
                  )}
                  value={rule.pattern}
                  placeholder={patternPlaceholder}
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
              {secondaryField && (
                <TableCell className="border-border border-l p-0 focus-within:z-10 focus-within:ring-1 focus-within:ring-ring focus-within:ring-inset">
                  {secondaryField.render ? (
                    secondaryField.render({
                      rule,
                      disabled,
                      label: `${secondaryField.label} ${index + 1} for ${name}`,
                      onChange: nextRule => change(row, nextRule),
                    })
                  ) : (
                    <Input
                      aria-label={`${secondaryField.label} ${index + 1} for ${name}`}
                      className="h-9 min-w-0 rounded-none border-0 bg-transparent px-2 font-mono focus-visible:ring-0 pointer-coarse:h-11"
                      value={secondaryField.value(rule)}
                      placeholder={secondaryField.placeholder}
                      maxLength={512}
                      spellCheck={false}
                      disabled={disabled}
                      aria-invalid={secondaryField.invalid?.(rule)}
                      onKeyDown={event => {
                        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        event.currentTarget.blur();
                      }}
                      onChange={event =>
                        change(row, secondaryField.update(rule, event.target.value))
                      }
                    />
                  )}
                </TableCell>
              )}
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
                  options={permissionActions}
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
                    onEdit?.(null);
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
        <RuleDragOverlay
          drag={dragPreview.drag}
          offsetY={dragPreview.offsetY}
          patternPlaceholder={patternPlaceholder}
          secondaryField={secondaryField}
        />
      )}
      <span aria-live="polite" className="sr-only">
        {reorderStatus}
      </span>
      {!matchesRule && (
        <Button
          ref={add}
          type="button"
          variant="ghost"
          size="sm"
          className={cn(
            'justify-self-start hover:bg-surface-hover pointer-coarse:h-11',
            embedded ? 'm-2' : 'mt-1'
          )}
          disabled={disabled || addDisabled || rulesFor(addScope).length >= 100}
          onClick={() => {
            const rule = createRule();
            inputToFocus.current = rule;
            onOrderChange([...rows.map(row => row.rule), rule]);
            onChange(addScope, [...rulesFor(addScope), rule]);
          }}
        >
          <Plus aria-hidden="true" /> {addLabel}
        </Button>
      )}
    </div>
  );
}
