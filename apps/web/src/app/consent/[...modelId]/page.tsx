import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import {
  findCustomLlm,
  requiresCustomLlmDataConsent,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getCustomLlmDataConsentDate } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/data-consent';
import { countryName } from '@/lib/country-name';
import { DataConsentClient } from './DataConsentClient';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Model data terms',
};

type PageProps = {
  params: Promise<{ modelId: string[] }>;
};

function decodeModelId(segments: readonly string[]): string | null {
  try {
    return segments.map(segment => decodeURIComponent(segment)).join('/');
  } catch {
    return null;
  }
}

export default async function DataConsentPage({ params }: PageProps) {
  const modelId = decodeModelId((await params).modelId);
  const customLlm = modelId === null ? null : await findCustomLlm(modelId);
  if (!customLlm || !requiresCustomLlmDataConsent(customLlm.definition)) notFound();

  // Without an explicit callback the sign-in page returns to this path.
  const user = await getUserFromAuthOrRedirect();
  // The primary, so a consent given a moment ago is shown after a reload.
  const consentedAt = await getCustomLlmDataConsentDate(
    db,
    user.user_numeric_id,
    customLlm.public_id
  );
  const deniedCountries = (customLlm.definition.country_deny_list ?? [])
    .map(countryName)
    .sort((a, b) => a.localeCompare(b, 'en'));

  return (
    <DataConsentClient
      modelId={customLlm.public_id}
      displayName={customLlm.definition.display_name}
      description={customLlm.definition.public?.description ?? null}
      deniedCountries={deniedCountries}
      kiloUserId={user.id}
      userEmail={user.google_user_email}
      consentedAt={consentedAt === null ? null : new Date(consentedAt).toISOString()}
    />
  );
}
