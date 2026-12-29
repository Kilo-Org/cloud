import type { ReactNode } from 'react';
import { badgeVariants, type BadgeVariantProps } from '@/components/ui/badge-variants';
import {
  cardClassName,
  cardDescriptionClassName,
  cardHeaderClassName,
  cardTitleClassName,
  tableBodyClassName,
  tableCellClassName,
  tableClassName,
  tableHeadClassName,
  tableHeaderClassName,
  tableRowClassName,
} from '@/components/ui/primitive-classnames';
import { cn } from '@/lib/utils';

export function ViewerSection({
  id,
  title,
  description,
  actions,
  children,
}: {
  id: string;
  title: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-heading`}
      className={cn(cardClassName, 'scroll-mt-4', 'min-w-0')}
    >
      <div
        className={cn(cardHeaderClassName, 'flex-row flex-wrap items-start justify-between gap-3')}
      >
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id={`${id}-heading`} className={cardTitleClassName}>
            {title}
          </h2>
          {description ? <p className={cardDescriptionClassName}>{description}</p> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      <div className="min-w-0 space-y-4 p-6 pt-0">{children}</div>
    </section>
  );
}

export function SubSection({
  id,
  title,
  description,
  actions,
  children,
}: {
  id?: string;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-label={title} className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <h3 className="type-label text-foreground">{title}</h3>
          {description ? (
            <div className="type-body text-muted-foreground break-words">{description}</div>
          ) : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function Pill({
  children,
  variant = 'outline',
}: {
  children: ReactNode;
  variant?: BadgeVariantProps['variant'];
}) {
  return <span className={badgeVariants({ variant })}>{children}</span>;
}

export function ViewerLink({
  href,
  children,
  ariaLabel,
}: {
  href: string;
  children: ReactNode;
  ariaLabel?: string;
}) {
  return (
    <a
      href={href}
      aria-label={ariaLabel}
      className="type-body text-link hover:text-link-hover rounded-sm underline-offset-4 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
    >
      {children}
    </a>
  );
}

export function CodeText({ children }: { children: ReactNode }) {
  return <code className="font-mono text-xs break-all text-foreground">{children}</code>;
}

const viewerTimestampFormatter = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'UTC',
  timeZoneName: 'short',
});

function formatViewerTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : viewerTimestampFormatter.format(date);
}

export function ViewerTimestamp({ value, className }: { value: string; className?: string }) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return (
      <span className={cn('text-xs break-all text-muted-foreground', className)}>{value}</span>
    );
  }
  return (
    <time
      dateTime={value}
      title={value}
      className={cn('whitespace-nowrap text-xs text-muted-foreground', className)}
    >
      {viewerTimestampFormatter.format(date)}
    </time>
  );
}

export function Fields({ children }: { children: ReactNode }) {
  return <dl className="grid gap-2">{children}</dl>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:gap-3">
      <dt className="type-label text-muted-foreground w-44 shrink-0">{label}</dt>
      <dd className="type-body min-w-0 flex-1 break-words">{children}</dd>
    </div>
  );
}

export function InertPre({ text, label }: { text: string; label: string }) {
  return (
    <pre
      aria-label={label}
      className="type-body max-h-[32rem] overflow-auto rounded-md border border-border bg-surface-raised p-3 font-mono text-xs break-words whitespace-pre-wrap text-foreground"
    >
      {text}
    </pre>
  );
}

export function JsonPre({ value, label }: { value: unknown; label: string }) {
  const rendered = JSON.stringify(value, null, 2) ?? 'null';
  return <InertPre text={rendered} label={label} />;
}

export function Notice({
  tone = 'stale',
  children,
}: {
  tone?: 'stale' | 'empty' | 'unavailable';
  children: ReactNode;
}) {
  return (
    <div
      role="status"
      className={cn(
        'type-body rounded-md border px-3 py-2',
        tone === 'unavailable'
          ? 'border-status-warning-border bg-status-warning-surface text-status-warning'
          : tone === 'stale'
            ? 'border-status-warning-border bg-status-warning-surface text-status-warning'
            : 'border-border bg-surface-raised text-muted-foreground'
      )}
    >
      {children}
    </div>
  );
}

export function TableWrap({ children }: { children: ReactNode }) {
  return (
    <div className="w-full max-w-full overflow-x-auto rounded-md border border-border">
      {children}
    </div>
  );
}

export function DataTable({
  caption,
  headers,
  children,
}: {
  caption?: string;
  headers: readonly string[];
  children: ReactNode;
}) {
  return (
    <TableWrap>
      <table className={tableClassName}>
        {caption ? <caption className="sr-only">{caption}</caption> : null}
        <thead className={tableHeaderClassName}>
          <tr>
            {headers.map(header => (
              <th key={header} scope="col" className={tableHeadClassName}>
                {header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className={tableBodyClassName}>{children}</tbody>
      </table>
    </TableWrap>
  );
}

export function DataRow({ children }: { children: ReactNode }) {
  return <tr className={tableRowClassName}>{children}</tr>;
}

export function DataCell({ children, className }: { children: ReactNode; className?: string }) {
  return <td className={cn(tableCellClassName, 'align-top', className)}>{children}</td>;
}

export function Pagination({
  label,
  firstHref,
  nextHref,
  hasCursor,
  cursorStale,
}: {
  label: string;
  firstHref: string;
  nextHref: string | null;
  hasCursor: boolean;
  cursorStale: boolean;
}) {
  if (!hasCursor && nextHref === null && !cursorStale) return null;
  return (
    <nav aria-label={`${label} pagination`} className="flex flex-wrap items-center gap-3">
      {cursorStale ? (
        <span className="type-label text-status-warning">
          The requested page is no longer available; showing the first page.
        </span>
      ) : null}
      {hasCursor ? <ViewerLink href={firstHref}>First page</ViewerLink> : null}
      {nextHref !== null ? <ViewerLink href={nextHref}>Next page</ViewerLink> : null}
    </nav>
  );
}
