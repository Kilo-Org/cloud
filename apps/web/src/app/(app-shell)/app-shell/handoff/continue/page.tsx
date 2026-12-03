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
  title: 'Continue to Kilo',
  robots: { index: false, follow: false },
};

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * A browser that already holds a Kilo session, opened from outside this origin
 * (the app's Custom Tab). Minting needs a same-origin navigation, so the user's
 * tap on this form starts one. The page never submits the form itself.
 */
export default async function AppShellContinuePage({ searchParams }: PageProps) {
  const search = await searchParams;
  const target = appShellTargetSchema.safeParse(
    Object.fromEntries(
      Object.entries(search).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value])
    )
  );
  if (!target.success) redirect(APP_SHELL_EXPIRED_PATH);

  return (
    <Card>
      <CardHeader className="text-center">
        <CardTitle>Continue to Kilo</CardTitle>
        <CardDescription>Continue with the Kilo account signed in to this browser.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col items-center">
        <form method="get" action={APP_SHELL_HANDOFF_START_PATH}>
          {Object.entries(target.data).map(([name, value]) => (
            <input key={name} type="hidden" name={name} value={value} />
          ))}
          <Button type="submit">Continue</Button>
        </form>
      </CardContent>
    </Card>
  );
}
