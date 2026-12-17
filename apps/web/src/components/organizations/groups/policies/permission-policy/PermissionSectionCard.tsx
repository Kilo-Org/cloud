import type { ReactNode } from 'react';

export function PermissionSectionCard({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="grid gap-2">
      <header className="grid gap-1">
        <h3 className="type-body font-medium">{title}</h3>
        <p className="type-label text-muted-foreground">{description}</p>
      </header>
      <div className="bg-background overflow-hidden rounded-xl border">{children}</div>
    </section>
  );
}
