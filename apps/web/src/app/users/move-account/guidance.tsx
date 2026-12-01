import type { ReactNode } from 'react';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';

export function Guidance({
  title,
  message,
  children,
}: {
  title: string;
  message?: string;
  children?: ReactNode;
}) {
  return (
    <AuthPageLayout>
      <section
        aria-labelledby="migration-heading"
        className="mx-auto flex w-full max-w-md flex-col gap-4 px-6 py-12"
      >
        <h1 id="migration-heading" className="text-2xl font-semibold">
          {title}
        </h1>
        {message && <p className="text-muted-foreground">{message}</p>}
        {children}
      </section>
    </AuthPageLayout>
  );
}
