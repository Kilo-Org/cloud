import { notFound } from 'next/navigation';
import { guidedMigrationEnvironment } from '@/lib/auth/guided-migration-config';
import { GuidedCallback } from '../actions';
import { Guidance } from '../guidance';

export default function MoveAccountReturnPage() {
  if (guidedMigrationEnvironment() === null) notFound();
  return (
    <Guidance title="Finish moving your account.">
      <GuidedCallback />
    </Guidance>
  );
}
