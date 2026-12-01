import { notFound } from 'next/navigation';
import {
  guidedFlowIdSchema,
  guidedMigrationEnvironment,
  guidedPagePath,
} from '@/lib/auth/guided-migration-config';
import { GuidedCallback } from '../actions';
import { Guidance } from '../guidance';

export default async function MoveAccountFinishPage({
  searchParams,
}: {
  searchParams: Promise<{ flow?: string }>;
}) {
  if (guidedMigrationEnvironment() === null) notFound();
  const flowId = guidedFlowIdSchema.safeParse((await searchParams).flow).data;
  return (
    <Guidance title="Finish moving your account.">
      <GuidedCallback endpoint={guidedPagePath('/api/auth/guided-migration', flowId)} />
    </Guidance>
  );
}
