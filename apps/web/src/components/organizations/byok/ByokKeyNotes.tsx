import React, { type ReactNode } from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import { isGatewayUserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { isLikelySubscription } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import { getStructuredCredentialKind } from '@kilocode/app-shared/byok-credentials';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { DIRECT_BYOK_PROVIDERS_LIST } from '@/lib/byok/provider-names';
import type { ByokModel } from '@/lib/byok/types';
import { costTrackingDisclaimer, subscriptionNote } from './ByokModels';

function CredentialFormat({ providerId }: { providerId: string }) {
  switch (getStructuredCredentialKind(providerId)) {
    case 'azure':
      return (
        <>
          <li>
            Enter JSON:{' '}
            <code className="break-all">{'{"apiKey": "...", "resourceName": "..."}'}</code>. The
            resource name is the subdomain of your endpoint, for example <code>my-resource</code> in{' '}
            <code>my-resource.openai.azure.com</code>.
          </li>
          <li>
            For custom deployment names, add <code>modelMappings</code> with{' '}
            <code>gatewayModelSlug</code> and <code>customModelId</code> entries.
          </li>
        </>
      );
    case 'bedrock':
      return (
        <>
          <li>
            Enter a Bedrock API key as JSON:{' '}
            <code className="break-all">{'{"apiKey": "...", "region": "us-east-1"}'}</code>. Use a
            region where your key and model are available, and replace the key before it expires.
          </li>
          <li>
            Or enter IAM credentials:{' '}
            <code className="break-all">
              {'{"accessKeyId": "...", "secretAccessKey": "...", "region": "us-east-1"}'}
            </code>
            . The IAM user needs <code>bedrock:InvokeModel</code> and{' '}
            <code className="break-all">bedrock:InvokeModelWithResponseStream</code>.
          </li>
        </>
      );
    case 'vertex':
      return (
        <>
          <li>
            Enter JSON:{' '}
            <code className="break-all">
              {
                '{"project": "...", "location": "global", "googleCredentials": {"clientEmail": "...", "privateKey": "..."}}'
              }
            </code>
          </li>
          <li>
            Enable the Vertex AI API and let the service account invoke the models you use. Claude
            models may also require access in Model Garden.
          </li>
        </>
      );
    case null:
      return null;
  }
}

/** Everything to know before saving a key, in the one block of the key form that holds notes. */
export function ByokKeyNotes({
  providerId,
  models,
  catalogMode,
  catalogModeOffered,
  canChangeCatalogMode,
  isOrganizationKey,
  isEditing,
}: {
  providerId: string;
  models: ByokModel[];
  catalogMode: boolean;
  catalogModeOffered: boolean;
  canChangeCatalogMode: boolean;
  isOrganizationKey: boolean;
  isEditing: boolean;
}) {
  const directProvider = DIRECT_BYOK_PROVIDERS_LIST.find(provider => provider.id === providerId);
  const needsPrefix = !!directProvider && !catalogMode;

  let usage: ReactNode;
  if (directProvider && catalogMode) {
    usage = (
      <>
        <li>
          This key is used when you select one of the Kilo catalog models below, including through
          Auto models and custom routers. Models with the <strong>{directProvider.name}</strong>{' '}
          prefix do not work in this mode
          {canChangeCatalogMode
            ? isEditing
              ? '; change the mode in the key list to use them.'
              : '; turn off Kilo catalog model IDs to use them.'
            : '.'}
        </li>
        {isOrganizationKey ? (
          <li>
            Organization model and provider restrictions apply. The key is not used when the
            provider allow-list excludes this provider.
          </li>
        ) : null}
      </>
    );
  } else if (directProvider) {
    usage = (
      <>
        <li>
          Select one of the models below in your client. After saving, they can take a few minutes
          and a client restart to appear.
        </li>
        {isOrganizationKey ? (
          <li>
            Organization model and provider restrictions do not apply to these models.
            {catalogModeOffered && (isEditing || !canChangeCatalogMode)
              ? ' Owners and admins can switch this key to Kilo catalog model IDs in the key list, so these restrictions apply.'
              : ''}
          </li>
        ) : null}
      </>
    );
  } else if (isGatewayUserByokProviderId(providerId)) {
    usage = (
      <>
        <li>
          This key is used for the models below, including embedding and System One models. If
          several keys can serve a model, the one highest in your key list is used; by default,
          provider keys come first, then Vercel AI Gateway, then OpenRouter.
          {providerId === 'openrouter' ? ' Transcription requests use only an OpenRouter key.' : ''}
        </li>
        {isOrganizationKey ? (
          <li>
            Organization model and provider restrictions apply. Advanced policies, such as an
            inference region, do not.
          </li>
        ) : null}
      </>
    );
  } else {
    usage = (
      <>
        <li>
          This key is used whenever your client requests one of the models below, including
          embedding and System One models. If several keys can serve a model, the one highest in
          your key list is used.
        </li>
        {isOrganizationKey ? (
          <li>
            Organization model and provider restrictions apply. The key is not used when the
            provider allow-list excludes this provider. Advanced policies, such as an inference
            region, do not apply.
          </li>
        ) : null}
      </>
    );
  }

  const tracksCosts = models.some(model => model.costTracking);
  const assumesSubscription =
    isLikelySubscription(providerId) && models.some(model => !model.costTracking);

  return (
    <Alert role="note" variant={needsPrefix ? 'warning' : 'default'} className="px-3 py-2">
      {needsPrefix ? <AlertTriangle /> : <Info />}
      <AlertDescription className="text-xs leading-relaxed">
        {needsPrefix ? (
          <p className="text-sm font-medium">
            You must use a model with the <strong>{directProvider.name}</strong> prefix to use this
            key
          </p>
        ) : null}
        <ul className="list-disc space-y-0.5 pl-4">
          <CredentialFormat providerId={providerId} />
          {usage}
          <li>
            {isEditing ? 'The key you enter replaces the saved one. ' : ''}
            Keys are encrypted and cannot be viewed after saving.
          </li>
          {assumesSubscription ? <li>{subscriptionNote}</li> : null}
          {tracksCosts ? <li>{costTrackingDisclaimer}</li> : null}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
