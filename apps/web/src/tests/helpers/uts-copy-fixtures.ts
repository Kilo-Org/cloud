import { inArray } from 'drizzle-orm';
import {
  uts_account_import_outbox,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { keyUtsImportSubjects } from '@kilocode/web-shared/lib/uts-bff/account-import-key';

export async function clearUtsCopyFixtures(subjects: string[]) {
  if (subjects.length === 0) return;
  const keys = await keyUtsImportSubjects(subjects);
  await db.delete(uts_account_import_outbox).where(
    inArray(
      uts_account_import_outbox.subject_key,
      keys.map(row => row.subject_key)
    )
  );
  await db
    .delete(uts_web_authority_outbox)
    .where(inArray(uts_web_authority_outbox.subject, subjects));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, subjects));
}
