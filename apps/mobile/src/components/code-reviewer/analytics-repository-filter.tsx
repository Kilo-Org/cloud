import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FieldSelect } from '@/components/ui/field-select';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { SearchField } from '@/components/ui/search-field';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { foldForSearch } from '@/i18n/fold-for-search';

const SEARCHABLE_OPTION_COUNT = 8;

type AnalyticsRepositoryFilterProps = Readonly<{
  value: string | undefined;
  options: readonly string[];
  onChange: (repository: string | undefined) => void;
}>;

/**
 * Repository filter for the analytics dashboard. The sheet only appears once
 * the platform has repositories, and a search field is added when the list is
 * long enough that scrolling alone would be slow.
 */
export function AnalyticsRepositoryFilter({
  value,
  options,
  onChange,
}: AnalyticsRepositoryFilterProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const searchable = options.length > SEARCHABLE_OPTION_COUNT;
  const filteredOptions = useMemo(() => {
    if (!searchable) {
      return options;
    }
    const query = foldForSearch(search.trim());
    if (query.length === 0) {
      return options;
    }
    return options.filter(option => foldForSearch(option).includes(query));
  }, [options, search, searchable]);

  const close = () => {
    setOpen(false);
    setSearch('');
  };

  return (
    <>
      <FieldSelect
        label={t('common.repository')}
        value={value ?? t('common.allRepositories')}
        placeholder={value === undefined}
        onPress={() => {
          setOpen(true);
        }}
      />
      <Sheet visible={open} onClose={close} snapPoints={['60%']}>
        <View className="flex-1">
          <SheetHeader
            title={t('common.repository')}
            variant="close"
            doneLabel={t('common.close')}
            topInset="never"
            underHandle
            onDone={close}
          />
          {searchable ? (
            <View className="px-4 pb-3">
              <SearchField
                placeholder={t('agentChat.repoPicker.searchLabel')}
                hasText={search.length > 0}
                onChangeText={setSearch}
                onClear={() => {
                  setSearch('');
                }}
              />
            </View>
          ) : null}
          <ScrollView className="flex-1" contentContainerClassName="px-4 pb-6">
            <RadioGroup label={t('common.repository')}>
              <RowGroup>
                <ChoiceRow
                  label={t('common.allRepositories')}
                  selected={value === undefined}
                  onPress={() => {
                    onChange(undefined);
                    close();
                  }}
                />
                {filteredOptions.map(option => (
                  <ChoiceRow
                    key={option}
                    label={option}
                    selected={value === option}
                    onPress={() => {
                      onChange(option);
                      close();
                    }}
                  />
                ))}
              </RowGroup>
            </RadioGroup>
            {searchable && filteredOptions.length === 0 ? (
              <Text variant="muted" className="mt-3">
                {t('codeReviewer.analytics.noMatchingRepositories')}
              </Text>
            ) : null}
          </ScrollView>
        </View>
      </Sheet>
    </>
  );
}
