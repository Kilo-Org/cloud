'use client';

import React, { useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { FlaskConical } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/Button';
import { ModelCombobox } from '@/components/shared/ModelCombobox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { getByokProviderDisplayName } from '@/lib/byok/provider-names';
import type { BYOKKeyTestResult, ByokModel } from '@/lib/byok/types';
import { useTRPC } from '@/lib/trpc/utils';

/**
 * Provider SDKs colour their error text for a terminal. A toast shows those
 * escape sequences as characters, so they are removed before the sentence is
 * rendered.
 */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex -- the escape byte is the target
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

/**
 * The key test reports an outcome rather than a message, so this copy
 * lives here. `rejected` names the credential problem itself and drops the
 * provider's own error text, which is SDK setup for a different audience.
 * `failed` keeps the provider's own sentence, which is where its reason lives,
 * with any terminal colour codes removed: a toast renders them as characters.
 */
function byokKeyTestMessage(result: BYOKKeyTestResult, providerId: string): string {
  switch (result.outcome) {
    case 'ok':
      return `API key test success. Provider: ${result.provider}. Model: ${result.model}.`;
    case 'incomplete':
      return 'API key test failed: the provider ended the test before it finished.';
    case 'unsupported-provider':
      return `Provider ${providerId} is no longer supported.`;
    case 'unreadable-key':
      return 'API key test failed: the stored key could not be read. Try again later.';
    case 'rejected':
      return `API key test failed: ${getByokProviderDisplayName(providerId)} rejected this API key. Check that the key is correct and has not been revoked.`;
    case 'failed':
      return result.detail
        ? `API key test failed: ${stripAnsi(result.detail)}`
        : 'API key test failed. Check the credential and try again.';
  }
}

export function showKeyTestResult(result: BYOKKeyTestResult, providerId: string) {
  const message = byokKeyTestMessage(result, providerId);
  if (result.outcome === 'ok') toast.success(message);
  else toast.error(message);
}

export function showKeyTestError(error: { message: string }) {
  toast.error(`Test failed: ${error.message}`);
}

/** The chosen test model, or the default while there is no choice that `models` still offers. */
export function selectTestModel(models: ByokModel[], choice: string | null): ByokModel | undefined {
  const testable = models.filter(model => model.keyTest);
  return (
    testable.find(model => model.id === choice) ??
    testable.find(model => model.keyTest === 'default')
  );
}

export function TestModelPicker({
  id,
  models,
  value,
  onChange,
  variant,
  isLoading = false,
  className,
}: {
  id: string;
  models: ByokModel[];
  value: ByokModel | undefined;
  onChange: (modelId: string) => void;
  variant: 'full' | 'compact';
  isLoading?: boolean;
  className?: string;
}) {
  const options = useMemo(
    () =>
      models
        .filter(model => model.keyTest)
        .map(({ id, name }) => ({ id, name, showGatewayMetadata: false })),
    [models]
  );
  return (
    <ModelCombobox
      id={id}
      label="Test model"
      models={options}
      value={value?.id}
      onValueChange={onChange}
      variant={variant}
      isLoading={isLoading}
      className={className}
      triggerAriaLabel={value ? `Test model: ${value.name}` : 'Test model'}
      modal
    />
  );
}

export type ModelListState = 'loading' | 'failed' | 'ready';

/** Stands in for the models of a provider while there are none to show. */
export function MissingModels({
  state,
  emptyText,
  onRetry,
}: {
  state: ModelListState;
  emptyText: string;
  onRetry: () => void;
}) {
  if (state === 'loading') {
    return (
      <p role="status" className="text-muted-foreground text-sm">
        Loading models…
      </p>
    );
  }
  if (state === 'ready') return <p className="text-muted-foreground text-sm">{emptyText}</p>;
  return (
    <p role="alert" className="text-sm">
      We could not load the models of this provider.{' '}
      <button
        type="button"
        className="focus-visible:ring-ring pointer-coarse:min-h-11 rounded-sm underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none"
        onClick={onRetry}
      >
        Try again
      </button>
    </p>
  );
}

type StoredKeyTestProps = {
  organizationId?: string;
  keyId: string;
  providerId: string;
  models: ByokModel[];
  modelsState: ModelListState;
  onRetryModels: () => void;
  emptyText: string;
};

function StoredKeyTestForm({
  organizationId,
  keyId,
  providerId,
  models,
  modelsState,
  onRetryModels,
  emptyText,
  onClose,
}: StoredKeyTestProps & { onClose: () => void }) {
  const trpc = useTRPC();
  const [choice, setChoice] = useState<string | null>(null);
  const testMutation = useMutation(trpc.byok.testApiKey.mutationOptions());
  const model = selectTestModel(models, choice);

  const test = () => {
    if (!model) return;
    testMutation.mutate(
      { ...(organizationId && { organizationId }), id: keyId, modelId: model.id },
      {
        onSuccess: result => {
          showKeyTestResult(result, providerId);
          if (result.outcome === 'ok') onClose();
        },
        onError: showKeyTestError,
      }
    );
  };

  return (
    <>
      {model ? (
        <TestModelPicker
          id={`test-model-${keyId}`}
          models={models}
          value={model}
          onChange={modelId => {
            setChoice(modelId);
            // Drops the result of a test with the previous model.
            testMutation.reset();
          }}
          variant="full"
        />
      ) : (
        <MissingModels state={modelsState} emptyText={emptyText} onRetry={onRetryModels} />
      )}
      <DialogFooter className="gap-2 sm:space-x-0">
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={test} disabled={!model || testMutation.isPending}>
          <FlaskConical className="size-4" />
          {testMutation.isPending ? 'Testing…' : 'Test key'}
        </Button>
      </DialogFooter>
    </>
  );
}

/** The test button of a stored key, with the dialog that chooses the model to test it with. */
export function StoredKeyTestDialog({
  keyLabel,
  ...form
}: StoredKeyTestProps & {
  keyLabel: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="secondary"
          size="sm"
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          title="Test API key"
          aria-label={`Test ${keyLabel}`}
        >
          <FlaskConical className="size-4" />
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-md gap-4 p-4">
        <DialogHeader className="text-left">
          <DialogTitle className="pr-8 wrap-anywhere">Test {keyLabel}</DialogTitle>
          <DialogDescription>
            Sends a short prompt to the model you choose. Your provider may bill you for it.
          </DialogDescription>
        </DialogHeader>
        <StoredKeyTestForm {...form} onClose={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}
