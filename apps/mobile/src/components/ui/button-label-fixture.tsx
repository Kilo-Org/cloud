/* eslint-disable no-literal-copy/no-literal-copy -- Development-only native layout fixture. */
import { useEffect, useState } from 'react';
import { ScrollView, View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { Plus } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { CATALOG_LOADERS } from '@/i18n/catalogs';
import { isCatalogAssetId, readCatalogAssetAsync } from '@/i18n/load-catalog';
import en from '@/i18n/locales/en.json';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useSideInsetMarginStyle } from '@/lib/screen-insets';

type HindiCatalog = typeof en;

// Development-only label layout cases opened through the dev fixture link.
// No API call, account or stored state.
export function ButtonLabelFixture() {
  const colors = useThemeColors();
  const [loading, setLoading] = useState(false);
  const [hi, setHi] = useState<HindiCatalog | null>(null);
  const sideInsetMarginStyle = useSideInsetMarginStyle();

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const entry = CATALOG_LOADERS.hi();
        const catalog = isCatalogAssetId(entry) ? await readCatalogAssetAsync(entry) : entry;
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- the cleanup sets this flag after the catalog read resolves.
        if (!cancelled) {
          setHi(catalog as HindiCatalog);
        }
      } catch {
        // Dev-only fixture stays on its placeholder if the catalog cannot load.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (hi === null) {
    return null;
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title="Button labels" />
      <ScrollView style={sideInsetMarginStyle} contentContainerClassName={SCREEN_BODY_CLASS}>
        <Text>Hindi · full width</Text>
        <Button>
          <Plus size={16} color={colors.primaryForeground} />
          <Text>{hi.profiles.newProfile}</Text>
        </Button>
        <Button variant="outline" size="action">
          <Text>{hi.agentChat.session.continueInNewSession}</Text>
        </Button>
        <Text>English · full width</Text>
        <Button>
          <Plus size={16} color={colors.primaryForeground} />
          <Text>{en.profiles.newProfile}</Text>
        </Button>
        <Text>Content sized</Text>
        <View className="flex-row gap-3">
          <Button size="sm">
            <Text>{hi.profiles.newProfile}</Text>
          </Button>
          <Button size="icon" accessibilityLabel="Add">
            <Plus size={16} color={colors.primaryForeground} />
          </Button>
        </View>
        <Text>Narrow · complete multiline label</Text>
        <View className="w-[100px] self-center">
          <Button variant="outline" size="action">
            <Text>{hi.agentChat.session.continueInNewSession}</Text>
          </Button>
        </View>
        <Text>Italic · glyph overhang</Text>
        <Button variant="outline">
          <Text className="italic">Italic overhang label</Text>
        </Button>
        <Text>Loading · tap to toggle</Text>
        <Button loading={loading}>
          <Text>{hi.profiles.newProfile}</Text>
        </Button>
        <Text>Accent soft · busy spinner takes the label ink</Text>
        <Button variant="accent-soft">
          <Text>Accent soft label</Text>
        </Button>
        {/* Busy from the first frame: the gate opens this link without pressing
            Toggle loading, and an idle button cannot show where the spinner
            paints. */}
        <Button variant="accent-soft" loading>
          <Text>Accent soft label</Text>
        </Button>
        <Text>Inline wait · static marker under reduced motion</Text>
        <View className="flex-row items-center gap-2">
          <ActivityIndicator size="small" color={colors.mutedForeground} />
        </View>
        <Button
          variant="outline"
          onPress={() => {
            setLoading(value => !value);
          }}
        >
          <Text>Toggle loading</Text>
        </Button>
      </ScrollView>
    </View>
  );
}
