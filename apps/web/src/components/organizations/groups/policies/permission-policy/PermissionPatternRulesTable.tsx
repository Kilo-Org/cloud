import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from 'react';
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
  type LucideIcon,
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
import {
  TooltipContent,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { type AgentPermissionAction } from '@kilocode/app-shared/cloud-agent';
import { MAX_PERMISSION_POLICY_RULES } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import { cn } from '@/lib/utils';
import {
  permissionScopeLabels as osLabels,
  permissionScopes as scopes,
  type PermissionScope,
  type V2ShellRule as Rule,
} from './permission-policy-json';

const secondaryIcon = 'text-muted-foreground hover:text-muted-foreground';
const controlCell = 'border-border border-l p-0 text-center';
export const permissionActions = [
  'ask',
  'allow',
  'deny',
] as const satisfies readonly AgentPermissionAction[];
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
} satisfies Record<
  AgentPermissionAction,
  { label: string; icon: LucideIcon | null; color: string }
>;
type Action = AgentPermissionAction;
export type PatternRule = { pattern: string; action: Action };
export type PermissionPatternRow<RuleType extends PatternRule = Rule> = {
  rule: RuleType;
  os: PermissionScope;
  index: number;
};
type CachedRowBounds<RuleType extends PatternRule> = {
  top: number;
  bottom: number;
  row: PermissionPatternRow<RuleType> | undefined;
};
type RuleDrag<RuleType extends PatternRule = Rule> = {
  pointerId: number;
  row: PermissionPatternRow<RuleType>;
  startY: number;
  grabOffsetY: number;
  clientX: number;
  clientY: number;
  table: HTMLTableElement;
  tableRow: HTMLTableRowElement;
  handle: HTMLButtonElement;
  bounds: DOMRect;
  columns: string;
  portal: HTMLElement;
  handleLeft: number;
  tableBounds: { left: number; top: number; right: number; bottom: number };
  rowBounds: CachedRowBounds<RuleType>[];
};
type DragPreviewState<RuleType extends PatternRule = Rule> = {
  drag: RuleDrag<RuleType>;
  destination: PermissionPatternRow<RuleType> | null;
  offsetY: number;
};
type OsMenuRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};
type OsMenuState<RuleType extends PatternRule = Rule> = {
  row: PermissionPatternRow<RuleType>;
  position: number;
  trigger: HTMLButtonElement;
  triggerId: string;
  menuId: string;
  focusLast: boolean;
  rect: OsMenuRect;
};
type PatternRuleRowActions<RuleType extends PatternRule> = {
  change: (row: PermissionPatternRow<RuleType>, nextRule: RuleType) => void;
  changeOs: (
    row: PermissionPatternRow<RuleType>,
    position: number,
    destination: PermissionScope
  ) => void;
  remove: (row: PermissionPatternRow<RuleType>, osIndex: number) => void;
  dragStart: (event: PointerEvent<HTMLButtonElement>, row: PermissionPatternRow<RuleType>) => void;
  dragMove: (event: PointerEvent<HTMLButtonElement>) => void;
  dragEnd: (event: PointerEvent<HTMLButtonElement>, drop: boolean) => void;
  keyDown: (event: KeyboardEvent<HTMLButtonElement>, row: PermissionPatternRow<RuleType>) => void;
  setInputRef: (rule: RuleType, element: HTMLInputElement | null) => void;
  openOsMenu: (
    row: PermissionPatternRow<RuleType>,
    position: number,
    trigger: HTMLButtonElement,
    focusLast: boolean
  ) => void;
};
function measureDragBounds<RuleType extends PatternRule>(
  table: HTMLTableElement,
  tableRow: HTMLTableRowElement,
  handle: HTMLButtonElement,
  rows: PermissionPatternRow<RuleType>[]
) {
  const tableRect = table.getBoundingClientRect();
  const handleRect = handle.getBoundingClientRect();
  const columns: string[] = [];
  for (const cell of Array.from(tableRow.children)) {
    if (cell.tagName === 'TD' || cell.tagName === 'TH') {
      columns.push(`${cell.getBoundingClientRect().width}px`);
    }
  }
  let tableRowBounds: DOMRect | undefined;
  const rowBounds: CachedRowBounds<RuleType>[] = Array.from(
    table.querySelectorAll<HTMLTableRowElement>('tr[data-rule-position]')
  ).map(target => {
    const rect = target.getBoundingClientRect();
    if (target === tableRow) tableRowBounds = rect;
    const position = Number(target.getAttribute('data-rule-position'));
    return { top: rect.top, bottom: rect.bottom, row: rows[position] };
  });
  return {
    bounds: tableRowBounds ?? tableRow.getBoundingClientRect(),
    columns: columns.join(' '),
    handleLeft: handleRect.left,
    tableBounds: {
      left: tableRect.left,
      top: tableRect.top,
      right: tableRect.right,
      bottom: tableRect.bottom,
    },
    rowBounds,
  };
}
function destinationAtPoint<RuleType extends PatternRule>(
  active: RuleDrag<RuleType>,
  clientX: number,
  clientY: number
): PermissionPatternRow<RuleType> | null {
  if (clientX < active.handleLeft) return null;
  const x = Math.max(active.tableBounds.left + 1, clientX);
  if (x > active.tableBounds.right) return null;
  const target = active.rowBounds.find(bounds => clientY >= bounds.top && clientY <= bounds.bottom);
  const row = target?.row;
  return row && row.os === active.row.os && row.rule !== active.row.rule ? row : null;
}
function dragTransform<RuleType extends PatternRule>(active: RuleDrag<RuleType>, offsetY: number) {
  return `translate3d(${active.bounds.x}px, ${active.bounds.y + offsetY}px, 0)`;
}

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
    <TooltipRoot>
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
    </TooltipRoot>
  );
}

function OsCell({
  target,
  os,
  disabled,
  isMenuOpen,
  triggerId,
  menuId,
  onOpenMenu,
}: {
  target: string;
  os: PermissionScope;
  disabled: boolean;
  isMenuOpen: boolean;
  triggerId: string;
  menuId: string;
  onOpenMenu: (trigger: HTMLButtonElement, focusLast: boolean) => void;
}) {
  return (
    <TableCell className={controlCell}>
      <RuleIconButton
        id={triggerId}
        aria-label={`Operating system for ${target}: ${osLabels[os]}`}
        aria-haspopup="menu"
        aria-expanded={isMenuOpen}
        aria-controls={isMenuOpen ? menuId : undefined}
        tooltip={`Change operating system (${osLabels[os]})`}
        disabled={disabled}
        onClick={event => {
          if (!disabled) onOpenMenu(event.currentTarget, false);
        }}
        onKeyDown={event => {
          if (disabled) return;
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            onOpenMenu(event.currentTarget, true);
            return;
          }
          if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onOpenMenu(event.currentTarget, false);
          }
        }}
      >
        <OsIcon os={os} />
      </RuleIconButton>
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
    <TooltipProvider delayDuration={250} disableHoverableContent>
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
    </TooltipProvider>
  );
}

function RuleDragOverlay<RuleType extends PatternRule>({
  drag,
  offsetY,
  overlayRef,
  patternPlaceholder,
  secondaryField,
}: {
  drag: RuleDrag<RuleType>;
  offsetY: number;
  overlayRef?: Ref<HTMLDivElement>;
  patternPlaceholder: string;
  secondaryField?: PermissionRuleSecondaryField<RuleType>;
}) {
  const { rule, os } = drag.row;
  const { width, height } = drag.bounds;
  return createPortal(
    <div
      ref={overlayRef}
      aria-hidden="true"
      data-rule-drag-overlay=""
      className="bg-surface-raised ring-border pointer-events-none fixed top-0 left-0 z-[80] grid rounded-sm shadow-lg ring-1 will-change-transform"
      style={{
        width,
        height,
        gridTemplateColumns: drag.columns,
        transform: dragTransform(drag, offsetY),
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

type PatternRuleRowProps<RuleType extends PatternRule> = {
  row: PermissionPatternRow<RuleType>;
  position: number;
  labelIndex: number;
  name: string;
  noun: string;
  patternPlaceholder: string;
  secondaryField?: PermissionRuleSecondaryField<RuleType>;
  disabled: boolean;
  canReorder: boolean;
  isDragging: boolean;
  isOsMenuOpen: boolean;
  actions: PatternRuleRowActions<RuleType>;
};

function PatternRuleRowComponent<RuleType extends PatternRule>({
  row,
  position,
  labelIndex,
  name,
  noun,
  patternPlaceholder,
  secondaryField,
  disabled,
  canReorder,
  isDragging,
  isOsMenuOpen,
  actions,
}: PatternRuleRowProps<RuleType>) {
  const { rule, os, index: osIndex } = row;
  const target = `pattern ${labelIndex + 1} for ${name}`;
  const osTriggerId = useId();
  const osMenuId = `${osTriggerId}-menu`;
  const inputRef = useCallback(
    (element: HTMLInputElement | null) => actions.setInputRef(rule, element),
    [actions, rule]
  );

  return (
    <TableRow data-rule-position={position} className={cn('group/rule', isDragging && 'opacity-0')}>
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
            onPointerDown={event => actions.dragStart(event, row)}
            onPointerMove={actions.dragMove}
            onPointerUp={event => actions.dragEnd(event, true)}
            onPointerCancel={event => actions.dragEnd(event, false)}
            onLostPointerCapture={event => actions.dragEnd(event, false)}
            onKeyDown={event => actions.keyDown(event, row)}
          >
            <GripVertical aria-hidden="true" />
          </Button>
        )}
        <Input
          ref={inputRef}
          aria-label={`Pattern ${labelIndex + 1} for ${name}`}
          className={cn(
            'h-9 min-w-0 rounded-none border-0 bg-transparent px-2 font-mono focus-visible:ring-0 pointer-coarse:h-11',
            canReorder && (secondaryField ? 'pl-8 pointer-coarse:pl-11' : 'pointer-coarse:pl-8')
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
          onChange={event => actions.change(row, { ...rule, pattern: event.target.value })}
        />
      </TableCell>
      {secondaryField && (
        <TableCell className="border-border border-l p-0 focus-within:z-10 focus-within:ring-1 focus-within:ring-ring focus-within:ring-inset">
          {secondaryField.render ? (
            secondaryField.render({
              rule,
              disabled,
              label: `${secondaryField.label} ${labelIndex + 1} for ${name}`,
              onChange: nextRule => actions.change(row, nextRule),
            })
          ) : (
            <Input
              aria-label={`${secondaryField.label} ${labelIndex + 1} for ${name}`}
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
                actions.change(row, secondaryField.update(rule, event.target.value))
              }
            />
          )}
        </TableCell>
      )}
      <OsCell
        target={target}
        os={os}
        disabled={disabled}
        isMenuOpen={isOsMenuOpen}
        triggerId={osTriggerId}
        menuId={osMenuId}
        onOpenMenu={(trigger, focusLast) => actions.openOsMenu(row, position, trigger, focusLast)}
      />
      <TableCell className={controlCell}>
        <RuleActions
          target={target}
          value={rule.action}
          options={permissionActions}
          disabled={disabled}
          onChange={action => actions.change(row, { ...rule, action })}
        />
      </TableCell>
      <TableCell className={controlCell}>
        <RuleIconButton
          className={secondaryIcon}
          aria-label={`Delete ${target}`}
          tooltip={`Delete ${noun}`}
          disabled={disabled}
          onClick={() => actions.remove(row, osIndex)}
        >
          <Trash2 aria-hidden="true" />
        </RuleIconButton>
      </TableCell>
    </TableRow>
  );
}

function arePatternRuleRowPropsEqual<RuleType extends PatternRule>(
  previous: PatternRuleRowProps<RuleType>,
  next: PatternRuleRowProps<RuleType>
) {
  return (
    previous.row.rule === next.row.rule &&
    previous.row.os === next.row.os &&
    previous.row.index === next.row.index &&
    previous.position === next.position &&
    previous.labelIndex === next.labelIndex &&
    previous.name === next.name &&
    previous.noun === next.noun &&
    previous.patternPlaceholder === next.patternPlaceholder &&
    previous.secondaryField === next.secondaryField &&
    previous.disabled === next.disabled &&
    previous.canReorder === next.canReorder &&
    previous.isDragging === next.isDragging &&
    previous.isOsMenuOpen === next.isOsMenuOpen &&
    previous.actions === next.actions
  );
}

const PatternRuleRow = memo(
  PatternRuleRowComponent,
  arePatternRuleRowPropsEqual
) as unknown as typeof PatternRuleRowComponent;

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
  const dragPreviewRef = useRef<DragPreviewState<RuleType> | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<number | null>(null);
  const boundsDirtyRef = useRef(false);
  const pendingMoveRef = useRef(false);
  const detachDragListeners = useRef<(() => void) | null>(null);
  const [dragPreview, setDragPreview] = useState<DragPreviewState<RuleType> | null>(null);
  const [reorderStatus, setReorderStatus] = useState('');
  const [osMenu, setOsMenu] = useState<OsMenuState<RuleType> | null>(null);
  const osMenuRef = useRef<OsMenuState<RuleType> | null>(null);
  const pendingOsMenuFocusRef = useRef<HTMLButtonElement | null>(null);
  osMenuRef.current = osMenu;

  const positions = useMemo(
    () => new Map(order.map((rule, index) => [ruleIdentities?.get(rule) ?? rule, index] as const)),
    [order, ruleIdentities]
  );
  const rulesByOs = useMemo(() => Map.groupBy(rules, row => row.os), [rules]);
  const rows = useMemo(() => {
    const identity = (rule: RuleType) => ruleIdentities?.get(rule) ?? rule;
    const byRule = new Map<RuleType, PermissionPatternRow<RuleType>[]>();
    for (const row of rules) {
      const key = identity(row.rule);
      const bucket = byRule.get(key);
      if (bucket) bucket.push(row);
      else byRule.set(key, [row]);
    }
    const ordered: PermissionPatternRow<RuleType>[] = [];
    const matched = new Set<PermissionPatternRow<RuleType>>();
    const seen = new Set<RuleType>();
    let orderedAll = true;
    for (const rule of order) {
      const key = identity(rule);
      if (seen.has(key)) {
        orderedAll = false;
        break;
      }
      seen.add(key);
      const bucket = byRule.get(key);
      if (!bucket) continue;
      if (bucket.length !== 1) {
        orderedAll = false;
        break;
      }
      const row = bucket[0];
      if (!row) continue;
      matched.add(row);
      ordered.push(row);
    }
    if (!orderedAll) {
      ordered.length = 0;
      matched.clear();
      ordered.push(
        ...rules.toSorted(
          (a, b) =>
            (positions.get(identity(a.rule)) ?? order.length) -
            (positions.get(identity(b.rule)) ?? order.length)
        )
      );
    } else {
      for (const row of rules) {
        if (!matched.has(row)) ordered.push(row);
      }
    }
    const nextIndexByOs = new Map<PermissionScope, number>();
    return ordered.map(row => {
      const index = nextIndexByOs.get(row.os) ?? 0;
      nextIndexByOs.set(row.os, index + 1);
      return rulesByOs.get(row.os)?.[index] ?? row;
    });
  }, [rules, order, ruleIdentities, positions, rulesByOs]);
  const scopedRows = useMemo(
    () =>
      rows
        .map((row, position) => ({ row, position }))
        .filter(({ row }) => filter === 'all' || row.os === filter),
    [rows, filter]
  );
  const sortableRows = useMemo(
    () =>
      Map.groupBy(
        scopedRows.filter(({ row }) => !matchesRule || matchesRule(row.rule)),
        ({ row }) => row.os
      ),
    [scopedRows, matchesRule]
  );

  const latest = useRef({
    rows,
    rulesByOs,
    sortableRows,
    matchesRule,
    disabled,
    onOrderChange,
    onChange,
    onEdit,
    onMoveScope,
  });
  latest.current = {
    rows,
    rulesByOs,
    sortableRows,
    matchesRule,
    disabled,
    onOrderChange,
    onChange,
    onEdit,
    onMoveScope,
  };

  const rulesFor = useCallback((os: PermissionScope) => {
    return (latest.current.rulesByOs.get(os) ?? []).map(row => row.rule);
  }, []);

  const reorderedScope = useCallback(
    (source: PermissionPatternRow<RuleType>, destination: PermissionPatternRow<RuleType>) => {
      const next = [...(latest.current.rulesByOs.get(source.os) ?? [])];
      next.splice(source.index, 1);
      next.splice(destination.index, 0, source);
      return next;
    },
    []
  );

  const previewOrder = useCallback(
    (source: PermissionPatternRow<RuleType>, destination: PermissionPatternRow<RuleType>) => {
      const { matchesRule: currentMatchesRule, sortableRows: currentSortableRows } = latest.current;
      const visible = reorderedScope(source, destination).filter(
        row => !currentMatchesRule || currentMatchesRule(row.rule)
      );
      return new Map(
        currentSortableRows.get(source.os)?.map(({ position }, i) => [position, visible[i]])
      );
    },
    [reorderedScope]
  );

  const previewRows = useMemo(() => {
    if (!dragPreview?.destination) return null;
    return previewOrder(dragPreview.drag.row, dragPreview.destination);
  }, [dragPreview, previewOrder]);

  const stopDragListeners = useCallback(() => {
    detachDragListeners.current?.();
    detachDragListeners.current = null;
  }, []);

  const refreshDragBounds = useCallback(() => {
    const active = drag.current;
    if (!active) return;
    const previousWidth = active.bounds.width;
    const previousHeight = active.bounds.height;
    const previousColumns = active.columns;
    const measured = measureDragBounds(
      active.table,
      active.tableRow,
      active.handle,
      latest.current.rows
    );
    active.bounds = measured.bounds;
    active.columns = measured.columns;
    active.handleLeft = measured.handleLeft;
    active.tableBounds = measured.tableBounds;
    active.rowBounds = measured.rowBounds;
    const offsetY = active.clientY - active.grabOffsetY - active.bounds.top;
    const destination = destinationAtPoint(active, active.clientX, active.clientY);
    if (overlayRef.current) {
      overlayRef.current.style.transform = dragTransform(active, offsetY);
      overlayRef.current.style.width = `${active.bounds.width}px`;
      overlayRef.current.style.height = `${active.bounds.height}px`;
      overlayRef.current.style.gridTemplateColumns = active.columns;
    }
    const previous = dragPreviewRef.current;
    if (
      previous &&
      (destination !== previous.destination ||
        offsetY !== previous.offsetY ||
        active.bounds.width !== previousWidth ||
        active.bounds.height !== previousHeight ||
        active.columns !== previousColumns)
    ) {
      const next = { drag: active, destination, offsetY };
      dragPreviewRef.current = next;
      setDragPreview(next);
    }
  }, []);

  const flushDragFrame = useCallback(() => {
    const active = drag.current;
    if (!active) return;
    const dirty = boundsDirtyRef.current;
    boundsDirtyRef.current = false;
    const pending = pendingMoveRef.current;
    pendingMoveRef.current = false;
    if (!dirty && !pending) return;
    if (dirty) refreshDragBounds();
    if (!pending) return;
    const offsetY = active.clientY - active.grabOffsetY - active.bounds.top;
    const destination = destinationAtPoint(active, active.clientX, active.clientY);
    if (overlayRef.current) {
      overlayRef.current.style.transform = dragTransform(active, offsetY);
    }
    const previous = dragPreviewRef.current;
    if (!previous) {
      if (Math.abs(offsetY) < 4) return;
      const next = { drag: active, destination, offsetY };
      dragPreviewRef.current = next;
      setDragPreview(next);
      return;
    }
    if (previous.destination !== destination) {
      const next = { drag: active, destination, offsetY };
      dragPreviewRef.current = next;
      setDragPreview(next);
    }
  }, [refreshDragBounds]);

  const scheduleDragFrame = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      flushDragFrame();
    });
  }, [flushDragFrame]);

  useEffect(() => {
    return () => {
      stopDragListeners();
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      boundsDirtyRef.current = false;
      pendingMoveRef.current = false;
      drag.current = null;
      dragPreviewRef.current = null;
    };
  }, [stopDragListeners]);

  const clearDrag = useCallback(() => {
    stopDragListeners();
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    boundsDirtyRef.current = false;
    pendingMoveRef.current = false;
    drag.current = null;
    dragPreviewRef.current = null;
    setDragPreview(null);
  }, [stopDragListeners]);

  const move = useCallback(
    (
      source: PermissionPatternRow<RuleType>,
      destination: PermissionPatternRow<RuleType>,
      handle: HTMLButtonElement
    ) => {
      const current = latest.current;
      const table = handle.closest('table');
      const position = current.rows.findIndex(row => row.rule === destination.rule);
      const next = reorderedScope(source, destination);
      current.onOrderChange(
        current.rows.map(row => (row.os === source.os ? next[row.index].rule : row.rule))
      );
      current.onChange(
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
    },
    [reorderedScope]
  );

  const finishDrag = useCallback(
    (event: PointerEvent<HTMLButtonElement>, drop: boolean) => {
      const active = drag.current;
      if (!active || active.pointerId !== event.pointerId) return;
      const shouldDrop =
        drop && !latest.current.disabled && Math.abs(event.clientY - active.startY) >= 4;
      if (shouldDrop && boundsDirtyRef.current) refreshDragBounds();
      clearDrag();
      if (!shouldDrop) return;
      const destination = destinationAtPoint(active, event.clientX, event.clientY);
      if (destination) move(active.row, destination, event.currentTarget);
    },
    [clearDrag, move, refreshDragBounds]
  );

  const dragStart = useCallback(
    (event: PointerEvent<HTMLButtonElement>, row: PermissionPatternRow<RuleType>) => {
      if (!event.isPrimary || event.button !== 0) return;
      const handle = event.currentTarget;
      const tableRow = handle.closest<HTMLTableRowElement>('tr');
      const table = handle.closest<HTMLTableElement>('table');
      if (!tableRow || !table) return;
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      const measured = measureDragBounds(table, tableRow, handle, latest.current.rows);
      drag.current = {
        pointerId: event.pointerId,
        row,
        startY: event.clientY,
        grabOffsetY: event.clientY - measured.bounds.top,
        clientX: event.clientX,
        clientY: event.clientY,
        table,
        tableRow,
        handle,
        ...measured,
        portal: handle.ownerDocument.body,
      };
      stopDragListeners();
      const view = handle.ownerDocument.defaultView;
      if (view) {
        const refresh = () => {
          if (!drag.current) return;
          boundsDirtyRef.current = true;
          scheduleDragFrame();
        };
        view.addEventListener('scroll', refresh, true);
        view.addEventListener('resize', refresh);
        detachDragListeners.current = () => {
          view.removeEventListener('scroll', refresh, true);
          view.removeEventListener('resize', refresh);
        };
      }
    },
    [scheduleDragFrame, stopDragListeners]
  );

  const dragMove = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      const active = drag.current;
      if (active?.pointerId !== event.pointerId) return;
      active.clientX = event.clientX;
      active.clientY = event.clientY;
      pendingMoveRef.current = true;
      scheduleDragFrame();
    },
    [scheduleDragFrame]
  );

  const change = useCallback((row: PermissionPatternRow<RuleType>, nextRule: RuleType) => {
    const current = latest.current;
    current.onOrderChange(current.rows.map(({ rule }) => (rule === row.rule ? nextRule : rule)));
    current.onEdit?.(nextRule);
    const nextRules = (current.rulesByOs.get(row.os) ?? []).map((item, i) =>
      i === row.index ? nextRule : item.rule
    );
    current.onChange(row.os, nextRules);
  }, []);

  const changeOs = useCallback(
    (row: PermissionPatternRow<RuleType>, position: number, destination: PermissionScope) => {
      const current = latest.current;
      current.onOrderChange(current.rows.map(item => item.rule));
      current.onMoveScope(
        row,
        destination,
        current.rows.slice(0, position).filter(item => item.os === destination).length
      );
    },
    []
  );

  const remove = useCallback((row: PermissionPatternRow<RuleType>, osIndex: number) => {
    const current = latest.current;
    add.current?.focus();
    current.onOrderChange(
      current.rows
        .filter(item => item.rule !== row.rule || item.os !== row.os)
        .map(item => item.rule)
    );
    current.onEdit?.(null);
    const nextRules = (current.rulesByOs.get(row.os) ?? [])
      .map(item => item.rule)
      .filter((_, i) => i !== osIndex);
    current.onChange(row.os, nextRules);
  }, []);

  const keyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, row: PermissionPatternRow<RuleType>) => {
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
      const siblings = latest.current.sortableRows.get(row.os) ?? [];
      const from = siblings.findIndex(item => item.row.rule === row.rule && item.row.os === row.os);
      const to = siblings[from + (event.key === 'ArrowUp' ? -1 : 1)];
      if (!to) return;
      move(row, to.row, event.currentTarget);
    },
    [clearDrag, move]
  );

  const setInputRef = useCallback((rule: RuleType, element: HTMLInputElement | null) => {
    if (element && inputToFocus.current === rule) {
      inputToFocus.current = null;
      element.focus();
    }
  }, []);

  const openOsMenu = useCallback(
    (
      row: PermissionPatternRow<RuleType>,
      position: number,
      trigger: HTMLButtonElement,
      focusLast: boolean
    ) => {
      const rect = trigger.getBoundingClientRect();
      pendingOsMenuFocusRef.current = null;
      const next: OsMenuState<RuleType> = {
        row,
        position,
        trigger,
        triggerId: trigger.id,
        menuId: `${trigger.id}-menu`,
        focusLast,
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      };
      osMenuRef.current = next;
      setOsMenu(next);
    },
    []
  );

  const closeOsMenu = useCallback((restoreFocus: boolean) => {
    const current = osMenuRef.current;
    if (!current) return;
    osMenuRef.current = null;
    pendingOsMenuFocusRef.current = restoreFocus ? current.trigger : null;
    setOsMenu(null);
  }, []);

  useEffect(() => {
    if (osMenu) return;
    const trigger = pendingOsMenuFocusRef.current;
    pendingOsMenuFocusRef.current = null;
    if (trigger?.isConnected) {
      trigger.focus({ preventScroll: true });
    }
  }, [osMenu]);

  useEffect(() => {
    if (!osMenu?.focusLast) return;
    const content = osMenu.trigger.ownerDocument.getElementById(osMenu.menuId);
    const items = content?.querySelectorAll<HTMLElement>('[role="menuitemradio"]');
    items?.[items.length - 1]?.focus();
  }, [osMenu]);

  useEffect(() => {
    if (!osMenu) return;
    const view = osMenu.trigger.ownerDocument.defaultView ?? window;
    const close = (event: Event) => {
      const target = event.target as Element | null;
      if (target?.closest?.('[data-os-menu-content], [data-os-menu-anchor]')) return;
      closeOsMenu(false);
    };
    view.addEventListener('scroll', close, true);
    view.addEventListener('resize', close);
    return () => {
      view.removeEventListener('scroll', close, true);
      view.removeEventListener('resize', close);
    };
  }, [osMenu, closeOsMenu]);

  useEffect(() => {
    if (disabled) closeOsMenu(false);
  }, [disabled, closeOsMenu]);

  const rowActions = useMemo<PatternRuleRowActions<RuleType>>(
    () => ({
      change,
      changeOs,
      remove,
      dragStart,
      dragMove,
      dragEnd: finishDrag,
      keyDown,
      setInputRef,
      openOsMenu,
    }),
    [change, changeOs, remove, dragStart, dragMove, finishDrag, keyDown, setInputRef, openOsMenu]
  );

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
  const addAtLimit = rulesFor(addScope).length >= MAX_PERMISSION_POLICY_RULES;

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
          if (matchesRule && !matchesRule(slot.rule)) return null;
          const siblings = sortableRows.get(row.os) ?? [];
          return (
            <PatternRuleRow
              key={position}
              row={row}
              position={position}
              labelIndex={index}
              name={name}
              noun={noun}
              patternPlaceholder={patternPlaceholder}
              secondaryField={secondaryField}
              disabled={disabled}
              canReorder={!disabled && siblings.length > 1}
              isDragging={dragPreview?.drag.row.rule === row.rule}
              isOsMenuOpen={osMenu?.position === position}
              actions={rowActions}
            />
          );
        })}
      </PermissionTable>
      {osMenu && (
        <DropdownMenu
          open
          onOpenChange={open => {
            if (!open) closeOsMenu(true);
          }}
        >
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden="true"
              data-os-menu-anchor=""
              style={{
                position: 'fixed',
                left: osMenu.rect.left,
                top: osMenu.rect.top,
                width: osMenu.rect.width,
                height: osMenu.rect.height,
                pointerEvents: 'none',
              }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            id={osMenu.menuId}
            aria-labelledby={osMenu.triggerId}
            data-os-menu-content=""
            align="center"
            className="z-[70]"
            onCloseAutoFocus={event => event.preventDefault()}
          >
            <DropdownMenuRadioGroup
              value={osMenu.row.os}
              onValueChange={value => {
                const next = scopes.find(os => os === value);
                if (!next || next === osMenu.row.os) {
                  closeOsMenu(true);
                  return;
                }
                const { row, position } = osMenu;
                rowActions.changeOs(row, position, next);
                closeOsMenu(true);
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
      )}
      {dragPreview && (
        <RuleDragOverlay
          drag={dragPreview.drag}
          offsetY={dragPreview.offsetY}
          overlayRef={overlayRef}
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
          disabled={disabled || addDisabled || addAtLimit}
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
