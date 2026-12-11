'use client';

import { useId, type ReactNode } from 'react';
import {
  ENKRYPT_CONFIGURABLE_PII_ENTITIES,
  type EnkryptConfigurablePiiEntity,
  type EnkryptDetectorId,
  type EnkryptPiiEntity,
} from '@kilocode/db/schema-types';
import { ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import {
  hasBlockingDetector,
  issueAt,
  type EnkryptGuardrailsIssues,
  type EnkryptInputDetectorsDraft,
} from './enkrypt-guardrails-draft';
import { FieldMessages } from './FieldMessages';

export type UpdateEnkryptDetector = <K extends EnkryptDetectorId>(
  id: K,
  patch: Partial<EnkryptInputDetectorsDraft[K]>
) => void;

type DetectorDetails = { label: string; description: string };

export const DETECTOR_DETAILS: Record<EnkryptDetectorId, DetectorDetails> = {
  injection_attack: {
    label: 'Prompt injection',
    description: 'Detects attempts to override instructions or jailbreak the model.',
  },
  pii: {
    label: 'Personal data and credentials',
    description:
      'Detects personal data such as names, email addresses and phone numbers, and credentials such as API keys, tokens and passwords, in every input including tool results.',
  },
  keyword_detector: {
    label: 'Banned keywords',
    description: 'Detects inputs that contain any keyword you list.',
  },
  topic_detector: {
    label: 'Topics',
    description: 'Flags inputs about any topic you list.',
  },
  policy_violation: {
    label: 'Policy violation',
    description: 'Flags inputs that break your organization policy, written as text or rules.',
  },
  toxicity: {
    label: 'Toxicity',
    description: 'Detects toxic, insulting, threatening, or hateful language.',
  },
  nsfw: {
    label: 'NSFW',
    description: 'Detects sexual or otherwise not-safe-for-work content.',
  },
  bias: {
    label: 'Bias',
    description: 'Detects biased or discriminatory language.',
  },
  sponge_attack: {
    label: 'Sponge attack',
    description: 'Detects inputs crafted to waste model compute.',
  },
};

export const PII_ENTITY_DETAILS: Record<EnkryptPiiEntity, { label: string; description: string }> =
  {
    pii: { label: 'Personal data', description: 'Names, email addresses, phone numbers.' },
    secrets: {
      label: 'Credentials and secrets',
      description:
        'API keys and tokens, access tokens, AWS secret keys, passwords, recovery codes.',
    },
    ip_address: { label: 'IP addresses', description: 'IPv4 and IPv6 addresses.' },
    url: { label: 'URLs', description: 'Web addresses.' },
  };

type DetectorChoice = 'off' | 'log' | 'block';

const DETECTOR_CHOICES: { value: DetectorChoice; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'log', label: 'Log only' },
  { value: 'block', label: 'Block' },
];

function choicePatch(choice: DetectorChoice) {
  return choice === 'off' ? { enabled: false } : { enabled: true, action: choice };
}

/** An input detector turned off is saved without its action, so it resumes at Block. */
function inputChoicePatch(choice: DetectorChoice) {
  return choice === 'off' ? { enabled: false, action: 'block' as const } : choicePatch(choice);
}

/** Only the configurable detectors are shown; the gateway turns the others off. */
export function EnkryptDetectorList({
  detectors,
  issues,
  onUpdate,
}: {
  detectors: EnkryptInputDetectorsDraft;
  issues: EnkryptGuardrailsIssues;
  onUpdate: UpdateEnkryptDetector;
}) {
  return (
    <DetectorSection
      title="Detectors"
      description="Block stops a flagged request. Log only records detections without delaying the request."
      note={
        hasBlockingDetector(detectors)
          ? 'Enkrypt has speed and capacity limits, so blocking scans can delay requests that are large or sent during busy periods.'
          : undefined
      }
    >
      {ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS.map(id => (
        <DetectorRow
          key={id}
          details={DETECTOR_DETAILS[id]}
          enabled={detectors[id].enabled}
          control={(labelId, descriptionId) => (
            <DetectorChoiceControl
              labelId={labelId}
              descriptionId={descriptionId}
              value={detectorChoice(detectors[id])}
              onChange={choice => onUpdate(id, inputChoicePatch(choice))}
            />
          )}
        >
          <DetectorOptions id={id} detectors={detectors} issues={issues} onUpdate={onUpdate} />
        </DetectorRow>
      ))}
    </DetectorSection>
  );
}

function detectorChoice(detector: { enabled: boolean; action: 'log' | 'block' }): DetectorChoice {
  return detector.enabled ? detector.action : 'off';
}

function DetectorSection({
  title,
  description,
  note,
  children,
}: {
  title: string;
  description: string;
  note?: string;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="grid gap-4">
      <div className="grid gap-1">
        <h4 id={titleId} className="text-sm font-semibold">
          {title}
        </h4>
        <p className="text-muted-foreground text-sm">{description}</p>
      </div>
      <ul className="divide-border divide-y rounded-md border px-4">{children}</ul>
      {note && <p className="text-muted-foreground text-sm">{note}</p>}
    </section>
  );
}

function DetectorRow({
  details,
  enabled,
  control,
  children,
}: {
  details: DetectorDetails;
  enabled: boolean;
  control: (labelId: string, descriptionId: string) => ReactNode;
  children: ReactNode;
}) {
  const labelId = useId();
  const descriptionId = useId();

  return (
    <li className="flex flex-col gap-3 py-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <span id={labelId} className="text-sm font-medium">
            {details.label}
          </span>
          <p id={descriptionId} className="text-muted-foreground text-sm">
            {details.description}
          </p>
        </div>
        {control(labelId, descriptionId)}
      </div>
      {enabled && children}
    </li>
  );
}

function DetectorChoiceControl({
  labelId,
  descriptionId,
  value,
  onChange,
}: {
  labelId: string;
  descriptionId: string;
  value: DetectorChoice;
  onChange: (value: DetectorChoice) => void;
}) {
  const name = useId();
  return (
    <div
      role="radiogroup"
      aria-labelledby={labelId}
      aria-describedby={descriptionId}
      className="bg-muted/40 inline-flex shrink-0 rounded-md border p-0.5"
    >
      {DETECTOR_CHOICES.map(choice => (
        <label
          key={choice.value}
          className={cn(
            'text-muted-foreground cursor-pointer rounded px-3 py-1 text-sm transition-colors',
            'hover:text-foreground has-[:checked]:bg-background has-[:checked]:text-foreground has-[:checked]:shadow-xs',
            'has-[:focus-visible]:ring-ring/50 has-[:focus-visible]:ring-[3px]'
          )}
        >
          <input
            type="radio"
            name={name}
            value={choice.value}
            checked={value === choice.value}
            onChange={() => onChange(choice.value)}
            className="sr-only"
          />
          {choice.label}
        </label>
      ))}
    </div>
  );
}

function DetectorOptions({
  id,
  detectors,
  issues,
  onUpdate,
}: {
  id: EnkryptDetectorId;
  detectors: EnkryptInputDetectorsDraft;
  issues: EnkryptGuardrailsIssues;
  onUpdate: UpdateEnkryptDetector;
}) {
  switch (id) {
    case 'pii':
      return (
        <OptionsPanel>
          <PiiEntitiesField
            entities={detectors.pii.entities}
            error={issueAt(issues, 'pii.entities')}
            onChange={entities => onUpdate(id, { entities })}
          />
          <p className="text-muted-foreground text-sm">
            Detection is best effort: Enkrypt misses some personal data and credentials, and can
            flag identifiers in source code, so Block may reject ordinary coding requests. Try Log
            only first.
            {detectors.pii.action === 'block' && detectors.pii.entities.includes('secrets') && (
              <>
                {' '}
                Once Enkrypt detects credentials, for example in a tool result that read a .env
                file, Block stops every request that still carries them until that message is
                reverted.
              </>
            )}
          </p>
        </OptionsPanel>
      );
    default:
      return null;
  }
}

function OptionsPanel({ children }: { children: ReactNode }) {
  return <div className="bg-muted/40 grid gap-4 rounded-md p-3">{children}</div>;
}

function PiiEntitiesField({
  entities,
  error,
  onChange,
}: {
  entities: EnkryptPiiEntity[];
  error: string | undefined;
  onChange: (entities: EnkryptPiiEntity[]) => void;
}) {
  const fieldId = useId();
  const toggleEntity = (entity: EnkryptConfigurablePiiEntity, checked: boolean) =>
    onChange(checked ? [...entities, entity] : entities.filter(selected => selected !== entity));

  return (
    <fieldset className="grid gap-3" aria-describedby={error ? `${fieldId}-error` : undefined}>
      <legend className="mb-3 text-sm font-medium">Data to detect</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        {ENKRYPT_CONFIGURABLE_PII_ENTITIES.map(entity => (
          <div key={entity} className="flex items-start gap-3">
            <Checkbox
              id={`${fieldId}-${entity}`}
              className="mt-0.5"
              checked={entities.includes(entity)}
              aria-describedby={`${fieldId}-${entity}-description`}
              onCheckedChange={checked => toggleEntity(entity, checked)}
            />
            <div className="grid gap-1">
              <Label htmlFor={`${fieldId}-${entity}`}>{PII_ENTITY_DETAILS[entity].label}</Label>
              <p id={`${fieldId}-${entity}-description`} className="text-muted-foreground text-sm">
                {PII_ENTITY_DETAILS[entity].description}
              </p>
            </div>
          </div>
        ))}
      </div>
      <FieldMessages errorId={`${fieldId}-error`} error={error} />
    </fieldset>
  );
}
