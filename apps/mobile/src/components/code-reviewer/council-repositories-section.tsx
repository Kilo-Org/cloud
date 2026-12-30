import { FlashList } from '@shopify/flash-list';
import { memo, type ReactNode, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ChoiceRow } from '@/components/ui/choice-row';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { councilRepositoryListPlan } from '@/lib/code-reviewer-council-view';

export type CouncilRepositoryOption = {
  id: number | string;
  fullName: string;
};

type CouncilRepositoryCellProps = Readonly<{
  repository: CouncilRepositoryOption;
  selected: boolean;
  disabled: boolean;
  onToggle: (id: number | string, nextSelected: boolean) => void;
}>;

const CouncilRepositoryCell = memo(function CouncilRepositoryCell({
  repository,
  selected,
  disabled,
  onToggle,
}: CouncilRepositoryCellProps) {
  return (
    <ChoiceRow
      multi
      label={repository.fullName}
      selected={selected}
      disabled={disabled}
      onPress={() => {
        onToggle(repository.id, !selected);
      }}
    />
  );
});

function repositoryKey(repository: CouncilRepositoryOption | undefined, index: number): string {
  return repository ? String(repository.id) : String(index);
}

/**
 * The council's repository opt-in list. Short selections keep the grouped
 * settings card with its natural height; selections past the six-row viewport
 * render through one bounded nested FlashList so only the visible rows mount
 * and toggling one repository repaints only that row.
 */
export function CouncilRepositoriesSection({
  repositories,
  selectedIds,
  disabled,
  onToggle,
}: Readonly<{
  repositories: CouncilRepositoryOption[];
  selectedIds: ReadonlySet<number | string>;
  disabled: boolean;
  onToggle: (id: number | string, nextSelected: boolean) => void;
}>) {
  const { t } = useTranslation();
  const plan = councilRepositoryListPlan(repositories.length);
  // Keep the row callback stable across parent renders changing the save
  // helper's identity, so an unrelated toggle leaves every other memoized cell
  // untouched.
  const onToggleRef = useRef(onToggle);
  onToggleRef.current = onToggle;
  const toggleRepository = useCallback((id: number | string, nextSelected: boolean) => {
    onToggleRef.current(id, nextSelected);
  }, []);
  // FlashList reads selection and disabled state through `extraData`, so an
  // opt-in change repaints the changed cell while memoized siblings bail out.
  const extraData = useMemo(() => ({ selectedIds, disabled }), [selectedIds, disabled]);
  const boundedListStyle = useMemo(
    () => (plan.virtualized ? { flex: 0, height: plan.height } : undefined),
    [plan.virtualized, plan.height]
  );

  const renderItem = useCallback(
    ({ item, index }: { item: CouncilRepositoryOption | undefined; index: number }) => {
      // FlashList can ask for an index past the end of a shorter rows array
      // React discarded with a deferred render; the row is then undefined.
      if (!item) {
        return null;
      }
      return (
        <RowGroupItem
          position={rowGroupPosition({
            first: index === 0,
            last: index === repositories.length - 1,
          })}
        >
          <CouncilRepositoryCell
            repository={item}
            selected={selectedIds.has(item.id)}
            disabled={disabled}
            onToggle={toggleRepository}
          />
        </RowGroupItem>
      );
    },
    [disabled, repositories.length, selectedIds, toggleRepository]
  );

  let content: ReactNode = null;
  if (repositories.length === 0) {
    content = (
      <Text variant="muted" className="text-xs">
        {t('codeReviewer.council.noRepositories')}
      </Text>
    );
  } else if (plan.virtualized) {
    content = (
      <View className="overflow-hidden rounded-xl">
        <FlashList<CouncilRepositoryOption>
          nestedScrollEnabled
          style={boundedListStyle}
          data={repositories}
          extraData={extraData}
          keyExtractor={repositoryKey}
          renderItem={renderItem}
        />
      </View>
    );
  } else {
    content = (
      <RowGroup>
        {repositories.map(repository => (
          <CouncilRepositoryCell
            key={repository.id}
            repository={repository}
            selected={selectedIds.has(repository.id)}
            disabled={disabled}
            onToggle={toggleRepository}
          />
        ))}
      </RowGroup>
    );
  }

  return <Section label={t('common.repositories')}>{content}</Section>;
}
