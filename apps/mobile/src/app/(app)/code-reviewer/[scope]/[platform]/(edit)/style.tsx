import { useTranslation } from 'react-i18next';

import { ConfigOptionRoute } from '@/components/code-reviewer/config-option-route';
import { REVIEW_STYLES } from '@/lib/code-reviewer-config';
import { STYLE_LABEL_KEYS, translateLabelKeys } from '@/lib/code-reviewer-labels';

export default function ReviewStyleRoute() {
  const { t } = useTranslation();
  return (
    <ConfigOptionRoute
      title={t('codeReviewer.style.title')}
      options={REVIEW_STYLES}
      select={data => data.reviewStyle}
      labels={translateLabelKeys(STYLE_LABEL_KEYS)}
      descriptions={{
        strict: t('codeReviewer.style.strict'),
        balanced: t('codeReviewer.style.balanced'),
        lenient: t('codeReviewer.style.lenient'),
        roast: t('codeReviewer.style.roast'),
      }}
      buildPatch={value => ({ reviewStyle: value })}
    />
  );
}
