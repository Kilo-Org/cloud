import type { ReactNode } from 'react';

type OrganizationsPageHeaderProps = {
  action?: ReactNode;
};

export function OrganizationsPageHeader({ action }: OrganizationsPageHeaderProps) {
  return (
    <header className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-col gap-2">
        <h1 className="type-title text-foreground">Organizations</h1>
        <p className="type-body text-muted-foreground">Manage and access your organizations</p>
      </div>
      {action && <div className="shrink-0 self-start sm:self-auto">{action}</div>}
    </header>
  );
}
