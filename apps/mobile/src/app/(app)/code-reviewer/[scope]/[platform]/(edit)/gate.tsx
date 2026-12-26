import { useTranslation } from 'react-i18next';

import { ConfigOptionRoute } from '@/components/code-reviewer/config-option-route';
import { GATE_THRESHOLDS } from '@/lib/code-reviewer-config';

export default function GateThresholdRoute() {
  const { t } = useTranslation();
  return (
    <ConfigOptionRoute
      title={t('codeReviewer.gate.title')}
      options={GATE_THRESHOLDS}
      select={data => data.gateThreshold}
      labels={{
        off: t('common.off'),
        all: t('common.all'),
        warning: t('codeReviewer.gateThreshold.warning'),
        critical: t('common.critical'),
      }}
      descriptions={{
        off: t('codeReviewer.gate.off'),
        all: t('codeReviewer.gate.all'),
        warning: t('codeReviewer.gate.warning'),
        critical: t('codeReviewer.gate.critical'),
      }}
      buildPatch={value => ({ gateThreshold: value })}
    />
  );
}
