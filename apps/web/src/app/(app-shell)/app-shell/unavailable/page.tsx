import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  APP_SHELL_EXPIRED_PATH,
  APP_SHELL_HANDOFF_START_PATH,
  appShellTargetSchema,
} from '@/lib/app-shell/shell-paths';

export const metadata: Metadata = {
  title: 'Try again',
  robots: { index: false, follow: false },
};

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * The browser's session could not be checked, so the start route minted
 * nothing and ended nothing. This page keeps the target, and its button
 * re-enters the same start URL with the same query: a recovered service
 * reaches the same entry as the original open.
 */
export default async function AppShellUnavailablePage({ searchParams }: PageProps) {
  const search = await searchParams;
  if (Object.values(search).some(value => Array.isArray(value))) redirect(APP_SHELL_EXPIRED_PATH);
  const target = appShellTargetSchema.safeParse(search);
  if (!target.success) redirect(APP_SHELL_EXPIRED_PATH);

  return (
    <Card>
      <CardHeader className="text-center">
        <CardTitle>Kilo could not check this browser</CardTitle>
        <CardDescription>
          Your session could not be checked just now. Try again, or close this window and start
          again from the Kilo App.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col items-center">
        <form method="get" action={APP_SHELL_HANDOFF_START_PATH}>
          {Object.entries(target.data).map(([name, value]) => (
            <input key={name} type="hidden" name={name} value={value} />
          ))}
          <Button type="submit">Try again</Button>
        </form>
      </CardContent>
    </Card>
  );
}
