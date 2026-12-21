'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { CheckCircle2, FileText, Loader2 } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { useTRPC } from '@/lib/trpc/utils';

type DataConsentClientProps = {
  modelId: string;
  displayName: string;
  description: string | null;
  deniedCountries: readonly string[];
  kiloUserId: string;
  userEmail: string;
  consentedAt: string | null;
};

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en', { dateStyle: 'long' });
}

function Terms({
  displayName,
  deniedCountries,
}: {
  displayName: string;
  deniedCountries: readonly string[];
}) {
  return (
    <div className="space-y-4 text-sm leading-6" data-testid="data-terms">
      <section className="space-y-1">
        <h2 className="font-medium">How your data is used</h2>
        <p className="text-muted-foreground">
          {displayName} is provided free of charge by a model provider whose identity is not
          disclosed. In exchange, the provider stores the prompts you send to {displayName} and the
          completions it returns, including any code, files, and tool output they contain. The
          provider may use this data for any purpose, including to improve its models and services.
        </p>
      </section>
      <section className="space-y-1">
        <h2 className="font-medium">What you agree not to send</h2>
        <p className="text-muted-foreground">
          You will not send personal data, confidential information, credentials or secrets, or any
          other sensitive data to {displayName}, whether it is yours or someone else&apos;s.
        </p>
      </section>
      {deniedCountries.length > 0 ? (
        <section className="space-y-1">
          <h2 className="font-medium">Where you may not use it</h2>
          <p className="text-muted-foreground">
            You will not use {displayName} from the following jurisdictions:
          </p>
          <ul className="text-muted-foreground list-disc pl-5" data-testid="denied-countries">
            {deniedCountries.map(country => (
              <li key={country}>{country}</li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="space-y-1">
        <h2 className="font-medium">Your consent cannot be withdrawn</h2>
        <p className="text-muted-foreground">
          Kilo sends your requests to the provider with a pseudonymous identifier instead of your
          name, email address, or other account details. Because the provider cannot tell who you
          are, this consent cannot be withdrawn and the data it stores cannot be deleted on your
          request. You can stop using {displayName} at any time.
        </p>
      </section>
      <section className="space-y-1">
        <h2 className="font-medium">Teams and organizations</h2>
        <p className="text-muted-foreground">
          This consent applies to your account only. Team and Enterprise administrators can still
          restrict access to {displayName} for their organization through its model and provider
          settings.
        </p>
      </section>
    </div>
  );
}

export function DataConsentClient({
  modelId,
  displayName,
  description,
  deniedCountries,
  kiloUserId,
  userEmail,
  consentedAt: initialConsentedAt,
}: DataConsentClientProps) {
  const trpc = useTRPC();
  const [agreed, setAgreed] = useState(false);
  const [consentedAt, setConsentedAt] = useState(initialConsentedAt);
  const accept = useMutation(
    trpc.customLlmDataConsent.accept.mutationOptions({
      onSuccess: result => setConsentedAt(result.consentedAt),
    })
  );

  return (
    <main className="bg-background flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-xl">
        <CardHeader className="text-center">
          <div className="bg-primary/10 mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full">
            {consentedAt ? (
              <CheckCircle2 className="text-primary h-10 w-10" />
            ) : (
              <FileText className="text-primary h-10 w-10" />
            )}
          </div>
          <CardTitle>Data terms for {displayName}</CardTitle>
          <CardDescription>
            <span className="font-mono">{modelId}</span>
            {description ? <span className="mt-2 block">{description}</span> : null}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <Terms displayName={displayName} deniedCountries={deniedCountries} />
          {consentedAt ? (
            <Alert data-testid="consent-accepted">
              <CheckCircle2 className="h-4 w-4" />
              <AlertDescription>
                You accepted these terms on {formatDate(consentedAt)}. Return to Kilo and send your
                message again to use {displayName}.
              </AlertDescription>
            </Alert>
          ) : (
            <div className="space-y-4 border-t pt-4">
              <div className="flex items-start gap-2 pointer-coarse:min-h-11">
                <Checkbox
                  id="accept-data-terms"
                  className="mt-0.5"
                  checked={agreed}
                  onCheckedChange={setAgreed}
                  disabled={accept.isPending}
                />
                <label
                  htmlFor="accept-data-terms"
                  className="text-sm leading-5 pointer-coarse:py-2"
                >
                  I have read and accept these terms for {userEmail}, and I understand that this
                  consent cannot be withdrawn.
                </label>
              </div>
              {accept.error ? (
                <Alert variant="destructive">
                  <AlertDescription>
                    {accept.error.data?.code === 'CONFLICT'
                      ? accept.error.message
                      : 'Your consent could not be saved. Try again in a moment.'}
                  </AlertDescription>
                </Alert>
              ) : null}
              <Button
                className="w-full"
                disabled={!agreed || accept.isPending}
                onClick={() => accept.mutate({ modelId, kiloUserId })}
              >
                {accept.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                Accept and continue
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
