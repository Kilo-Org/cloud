import { useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { SheetHeader } from '@/components/sheet-header';
import { SheetScrollView } from '@/components/tab-screen';
import { Card } from '@/components/ui/card';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';
import { type AvailableModel } from '@/lib/organization/model-access';
import {
  formatContextLength,
  formatModalities,
  formatModelPricing,
  formatRetirementDate,
} from '@/lib/organization/model-details';

/**
 * The read-only model metadata and reference catalog pricing, sized to its
 * content inside the native sheet.
 */
function ModelDetailsContent({
  model,
  onClose,
}: Readonly<{ model: AvailableModel; onClose: () => void }>) {
  const { t, i18n } = useTranslation();
  const description = model.description.trim();
  const contextLength = formatContextLength(model.context_length, i18n.language);
  const inputModalities = formatModalities(model.architecture.input_modalities, i18n.language);
  const outputModalities = formatModalities(model.architecture.output_modalities, i18n.language);
  const retirement = formatRetirementDate(model.retires_on, i18n.language);
  const pricing = formatModelPricing({
    pricing: model.pricing,
    outputModalities: model.architecture.output_modalities,
    locale: i18n.language,
    t,
  });

  return (
    <>
      <SheetHeader
        title={model.name}
        variant="close"
        onDone={onClose}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <SheetScrollView
        className="flex-1 bg-card"
        contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-12')}
      >
        {description ? (
          <Section label={t('prReview.description')}>
            <Card>
              <Text variant="muted" direction="auto">
                {description}
              </Text>
            </Card>
          </Section>
        ) : null}
        <Section label={t('common.details')}>
          <RowGroup>
            <KvRow
              label={t('organizationModelAccess.modelId')}
              value={model.id}
              selectable
              stackValue
              valueDirection="ltr"
              valueClassName="w-full"
            />
            <KvRow
              label={t('organizationModelAccess.contextLength')}
              value={contextLength}
              valueFace="text"
              stackValue
            />
            <KvRow
              label={t('organizationModelAccess.inputModalities')}
              value={inputModalities}
              valueFace="text"
              stackValue
            />
            <KvRow
              label={t('organizationModelAccess.outputModalities')}
              value={outputModalities}
              valueFace="text"
              stackValue
            />
            {retirement === undefined ? null : (
              <KvRow
                label={t('organizationModelAccess.retiresOn')}
                value={retirement}
                valueFace="text"
                stackValue
              />
            )}
          </RowGroup>
        </Section>
        <Section label={t('organizationModelAccess.referencePricing')}>
          <RowGroup>
            <KvRow
              label={t('agentChat.messageDetails.input')}
              value={pricing.input}
              valueFace="text"
              stackValue
            />
            <KvRow
              label={t('agentChat.messageDetails.output')}
              value={pricing.output}
              valueFace="text"
              stackValue
            />
            {pricing.cacheRead === undefined ? null : (
              <KvRow
                label={t('agentChat.messageDetails.cacheRead')}
                value={pricing.cacheRead}
                valueFace="text"
                stackValue
              />
            )}
            {pricing.cacheWrite === undefined ? null : (
              <KvRow
                label={t('agentChat.messageDetails.cacheWrite')}
                value={pricing.cacheWrite}
                valueFace="text"
                stackValue
              />
            )}
          </RowGroup>
          <Text variant="caption">{t('organizationModelAccess.referencePricingNote')}</Text>
        </Section>
      </SheetScrollView>
    </>
  );
}

/**
 * Native sheet over the organization's available-model metadata. The last model
 * stays rendered through the dismissal animation while the parent clears it.
 */
export function ModelDetailsSheet({
  visible,
  model,
  onClose,
}: Readonly<{
  visible: boolean;
  model: AvailableModel | null;
  onClose: () => void;
}>) {
  const lastModelRef = useRef<AvailableModel | null>(null);
  if (model !== null) {
    lastModelRef.current = model;
  }
  const shownModel = model ?? lastModelRef.current;
  return (
    <Sheet visible={visible} onClose={onClose}>
      {shownModel === null ? null : <ModelDetailsContent model={shownModel} onClose={onClose} />}
    </Sheet>
  );
}
