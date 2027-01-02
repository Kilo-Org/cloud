// The provider merge section (s6). The GitHub section derives its gate from
// the GitHub overview DTO; a GitLab MR / Bitbucket PR normalizes `mergeable`
// to null, so this arm offers the merge affordance directly and lets the
// confirmation sheet — which reads `providerReview.getMergeState` — render
// the restrictions list and refuse the submit. Auto-merge follows the
// capability list: GitLab (supported) gets the enable CTA, Bitbucket gets
// the explicit capability banner with the provider's reason — never a dead
// button and never a silent absence.

import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { PrReviewCapabilityBanner } from '@/components/pr-review/pr-review-capability-banner';
import { ClosedChip } from '@/components/pr-review/merge/pr-merge-section-parts';
import { providerPrMergeTitles } from '@/components/pr-review/merge/pr-merge-titles';
import { providerPrNounKey } from '@/components/pr-review/pr-review-provider-noun';
import { Button } from '@/components/ui/button';
import { GitMerge } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { isValidHeadSha, normalizeHeadSha } from '@/lib/pr-review/merge/head-sha';
import {
  providerPrCapabilities,
  type ProviderPrRef,
  providerPrSheetHref,
} from '@/lib/pr-review/provider-pr-ref';

type PrMergeSectionProviderProps = Readonly<{
  /** The provider ref the section pushes its sheet route under. */
  prRef: ProviderPrRef;
  /** The loaded overview head SHA the merge sheet must fence on. */
  headSha: string;
  /** The overview lifecycle state; `open` is the only mergeable one. */
  state: 'open' | 'closed' | 'merged';
}>;

export function PrMergeSectionProvider({ prRef, headSha, state }: PrMergeSectionProviderProps) {
  const router = useRouter();
  const colors = useThemeColors();
  const { t } = useTranslation();

  if (state !== 'open') {
    // A merged review needs no section: the state chip and the merged-by line
    // already say it merged. Only a closed one gets its own sentence.
    if (state === 'merged') {
      return null;
    }
    // Provider wording (s6): a closed GitLab merge request says "merge
    // request"; Bitbucket keeps "pull request" — that is its own noun.
    return <ClosedChip nounKey={providerPrNounKey(prRef.platform)} />;
  }

  if (!isValidHeadSha(headSha)) {
    return null;
  }
  const expectedHeadSha = normalizeHeadSha(headSha);

  const autoMerge = providerPrCapabilities(prRef.platform).autoMerge;
  const mergeLabel = providerPrMergeTitles(t, prRef.platform).action;

  return (
    <View className="gap-2">
      <Button
        onPress={() => {
          router.push(providerPrSheetHref(prRef, 'merge', { mode: 'merge', expectedHeadSha }));
        }}
        accessibilityLabel={mergeLabel}
      >
        <View className="flex-row items-center gap-2">
          <GitMerge size={14} color={colors.primaryForeground} />
          <Text>{t('prReview.merge.merge')}</Text>
        </View>
      </Button>
      {autoMerge.supported ? (
        <Button
          variant="outline"
          onPress={() => {
            router.push(
              providerPrSheetHref(prRef, 'merge', {
                mode: 'enable-auto-merge',
                expectedHeadSha,
              })
            );
          }}
          accessibilityLabel={t('prReview.merge.enableAutoMerge')}
        >
          <Text>{t('prReview.merge.enableAutoMerge')}</Text>
        </Button>
      ) : (
        <PrReviewCapabilityBanner capability={autoMerge} />
      )}
    </View>
  );
}
