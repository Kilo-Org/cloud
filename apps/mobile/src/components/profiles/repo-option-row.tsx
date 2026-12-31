import { memo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { type RepoOption } from '@/components/profiles/repo-bindings-model';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Eyebrow } from '@/components/ui/eyebrow';
import { Lock, Unlock } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

/**
 * One repo option: a private/public lock, the full name, the provider badge and
 * a check on the selected row. The accessible name is the full name — plus the
 * localized privacy qualifier for a private row, because the lock is decorative
 * and a screen reader would otherwise read both kinds of row the same way.
 */
export const RepoOptionRow = memo(function RepoOptionRow({
  repo,
  isSelected,
  onSelect,
}: Readonly<{ repo: RepoOption; isSelected: boolean; onSelect: (repo: RepoOption) => void }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const select = useCallback(() => {
    onSelect(repo);
  }, [onSelect, repo]);
  return (
    <ChoiceRow
      accessibleName={
        repo.private ? t('common.privateRepositoryA11y', { name: repo.fullName }) : repo.fullName
      }
      selected={isSelected}
      onPress={select}
    >
      <View className="min-w-0 flex-1 flex-row items-center gap-2">
        <View
          className="shrink-0"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          {repo.private ? (
            <Lock size={14} color={colors.mutedForeground} />
          ) : (
            <Unlock size={14} color={colors.mutedForeground} />
          )}
        </View>
        <Text variant="mono" className="min-w-0 flex-1 text-xs" numberOfLines={1}>
          {repo.fullName}
        </Text>
        <Eyebrow>{repo.platform === 'gitlab' ? 'GL' : 'GH'}</Eyebrow>
      </View>
    </ChoiceRow>
  );
});
