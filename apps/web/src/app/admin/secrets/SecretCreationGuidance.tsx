'use client';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Label } from '@/components/ui/label';
import {
  ADDITIONAL_INFISICAL_AUTOMATED_ROTATION,
  ADDITIONAL_INFISICAL_DYNAMIC_SECRETS,
  LIVE_INFISICAL_FEATURES,
  LIVE_TOKENLESS_PATHS,
  analyzeNewSecretKey,
} from '@/lib/admin-secrets/creation-guidance';

export type SecretCreationAttestation = readonly boolean[];

export const SECRET_CREATION_ATTESTATIONS: readonly string[] = [
  'Secret values only: this is a secret value, not non-secret env config (URLs without embedded credentials, hosts, domains, ports, regions, flags, timeouts, model names, and project or org IDs belong in Vercel env or wrangler.jsonc; keep credential-bearing connection URLs and secret webhook URLs in Infisical)',
  'Tokenless access is not viable: OIDC / WIF, STS service tokens, and Worker bindings do not fit this need',
  'Checked Infisical first: Dynamic Secrets, Automated Rotation, and Secret Syncs do not fit, or I requested super-admin setup',
];

export function emptySecretCreationAttestation(): SecretCreationAttestation {
  return SECRET_CREATION_ATTESTATIONS.map(() => false);
}

export function allSecretCreationAttestationsConfirmed(
  attestation: SecretCreationAttestation
): boolean {
  return SECRET_CREATION_ATTESTATIONS.every((_, index) => attestation[index] === true);
}

export function SecretCreationAdvisory() {
  return (
    <section
      aria-label="Secret creation guidance"
      className="flex flex-col gap-3 rounded-md border bg-card px-4 py-3 text-card-foreground"
    >
      <div>
        <h3 className="font-semibold">Before you create a secret</h3>
        <ol className="mt-1 list-decimal space-y-1 pl-5 text-sm">
          <li>
            <strong>Secret values only.</strong> Infisical stores secret values, not environment
            config. URLs without embedded credentials, hosts, domains, ports, regions, flags,
            timeouts, model names, and project or org IDs belong in Vercel env or wrangler.jsonc;
            keep credential-bearing connection URLs and secret webhook URLs in Infisical.
          </li>
          <li>
            <strong>Tokenless access first.</strong> Prefer OIDC / GCP Workload Identity Federation,
            STS short-lived service tokens, Cloudflare Service Bindings, or an STS dynamic grant
            over a new long-lived stored value.
          </li>
          <li>
            <strong>Infisical integrations.</strong> Check Dynamic Secrets, Automated Secret
            Rotation, and Secret Syncs before storing a durable credential; a super-admin configures
            the integration.
          </li>
        </ol>
      </div>

      <Collapsible>
        <CollapsibleTrigger asChild>
          <Button type="button" variant="outline" size="sm" className="self-start">
            Live Kilo paths and Infisical integrations (super-admin configured)
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="mt-2 flex flex-col gap-3 rounded-md border p-3 text-sm">
            <div>
              <h4 className="font-semibold">Live tokenless paths</h4>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {LIVE_TOKENLESS_PATHS.map(path => (
                  <li key={path.title}>
                    <strong>{path.title}.</strong> {path.detail}
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <h4 className="font-semibold">Live Infisical features (project kilo)</h4>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {LIVE_INFISICAL_FEATURES.map(path => (
                  <li key={path.title}>
                    <strong>{path.title}.</strong> {path.detail}
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <h4 className="font-semibold">
                Additional Infisical Dynamic Secrets (super-admin configured)
              </h4>
              <p className="mt-1">{ADDITIONAL_INFISICAL_DYNAMIC_SECRETS.join(', ')}.</p>
            </div>
            <div>
              <h4 className="font-semibold">
                Additional Infisical Dual-Phase Automated Rotation (super-admin configured)
              </h4>
              <p className="mt-1">{ADDITIONAL_INFISICAL_AUTOMATED_ROTATION.join(', ')}.</p>
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}

export function SecretKeyHints(props: { keyName: string }) {
  const hints = analyzeNewSecretKey(props.keyName);
  if (hints.length === 0) return null;

  return (
    <div className="flex flex-col gap-2">
      {hints.map(hint => (
        <Alert
          key={hint.code}
          variant={hint.severity === 'error' ? 'destructive' : 'warning'}
          data-hint-code={hint.code}
        >
          <AlertTitle>{hint.title}</AlertTitle>
          <AlertDescription>{hint.detail}</AlertDescription>
        </Alert>
      ))}
    </div>
  );
}

export function SecretCreationAttestations(props: {
  attestation: SecretCreationAttestation;
  onAttestationChange: (index: number, checked: boolean) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-sm font-semibold">
        Confirm all three before submitting a new production secret
      </legend>
      {SECRET_CREATION_ATTESTATIONS.map((label, index) => (
        <div key={label} className="flex items-start gap-2">
          <Checkbox
            id={`secret-attestation-${index}`}
            checked={props.attestation[index] === true}
            onCheckedChange={checked => props.onAttestationChange(index, checked === true)}
          />
          <Label htmlFor={`secret-attestation-${index}`} className="text-sm font-normal">
            {label}
          </Label>
        </div>
      ))}
    </fieldset>
  );
}
