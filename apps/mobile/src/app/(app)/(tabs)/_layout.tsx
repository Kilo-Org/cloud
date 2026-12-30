import { Tabs, usePathname, useSegments } from 'expo-router';
import { type BottomTabNavigationOptions, type TabsScreenOptions } from 'expo-router/js-tabs';
import { useLiveFontScale } from '@/lib/font-scale/system-font-scale-context';
import { Bot, House, MessageCircle, UserRound } from '@/components/ui/icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Platform, useWindowDimensions, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { SessionPreviewOverlay } from '@/components/agents/session-preview-overlay';
import { StateSurfaceInsets } from '@/components/centered-state-surface';
import { TabBarButton } from '@/components/tab-bar-button';
import { TabBarLabel } from '@/components/ui/tab-bar-label';
import { TabSwitchInputSettle } from '@/components/tab-screen-input-gate';
import { BlurBar } from '@/components/ui/blur-bar';
import { usePendingAppAction } from '@/lib/app-actions/use-pending-app-action';
import {
  isActiveSessionNeedsInput,
  useActiveSessionAttention,
} from '@/lib/hooks/use-active-session-attention';
import { useLiveAgentSessions } from '@/lib/hooks/use-agent-sessions';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useOrganization } from '@/lib/organization-context';
import { publishRenderedTabBarHeight, TabBarLabelContext } from '@/lib/tab-bar-clearance';
import { isFormSheetRoute, segmentsBeneathFormSheet } from '@/lib/form-sheet-routes';
import { profileTabPressListeners, tabPressListeners } from '@/lib/tab-press-listeners';
import {
  getEffectiveTabBarHeight,
  getTabBarHorizontalInset,
  getTabBarIconSize,
  shouldHideTabBar,
  shouldShowTabLabel,
  tabAccessibilityLabel,
  tabBarPosition,
  tabLabelLines,
  VISIBLE_TAB_COUNT,
} from '@/lib/tab-bar-layout';

const TAB_BAR_ICON_STYLE = {
  alignItems: 'center',
  justifyContent: 'center',
} satisfies ViewStyle;

export const unstable_settings = {
  initialRouteName: '(0_home)',
};

function TabBarBackground() {
  return (
    <BlurBar className="absolute inset-0">
      <View className="flex-1" />
    </BlurBar>
  );
}

export default function TabsLayout() {
  const pathname = usePathname();
  const segments = useSegments();
  const profileSegmentsKey = segments.join('\u0000');
  const profileListeners = useMemo(
    () => profileTabPressListeners(segments),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the segment content so an unchanged route keeps one listener identity
    [profileSegmentsKey]
  );
  const colors = useThemeColors();
  const { bottom, left, right } = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const fontScale = useLiveFontScale();
  // A form sheet covers the screen beneath it instead of becoming one, but a
  // sheet the app stack presents replaces that screen's route in `segments`, so
  // the layout keeps the last screen it showed. A sheet over a tab root then
  // leaves the root's bar — and the bottom inset this layout publishes for it —
  // in place, while a sheet over a pushed screen keeps the bar hidden. The
  // memory is only read while a sheet is up, so an effect can fill it.
  const sheetOverTabs = isFormSheetRoute(segments);
  const [lastScreenSegments, setLastScreenSegments] = useState<readonly string[]>(
    segmentsBeneathFormSheet(segments)
  );
  useEffect(() => {
    if (sheetOverTabs) {
      return;
    }
    setLastScreenSegments(previous =>
      previous.length === segments.length &&
      previous.every((segment, index) => segment === segments[index])
        ? previous
        : segments
    );
  }, [sheetOverTabs, segments]);
  const hideTabs = shouldHideTabBar(pathname, sheetOverTabs ? lastScreenSegments : segments);
  // A form sheet presented inside a tab stack (the organization sheets, the
  // pickers) covers this tab's screen. The covered scene hides itself through
  // the stack's screen layout gate, but the bar is rendered by this navigator
  // beside the scenes, outside every scene gate, so its entries stay in the
  // accessibility tree and a reader reaches them before the sheet's content.
  // While a form sheet route is presented, the entries carry the same hiding
  // presentation the covered scene uses: the sheet covers the bar, so it is
  // neither seen nor reached, and only the accessibility tree changes.
  const tabCount = VISIBLE_TAB_COUNT;
  // The label box is the tab item minus the bar's side safe areas and the
  // tab item's own padding (subtracted inside `tabLabelFits`). A window whose
  // width was never measured leaves the box unknown, so it is treated as
  // unbounded and every label keeps one line.
  const tabBarContentWidth = width - left - right;
  const tabItemWidth = Number.isFinite(tabBarContentWidth)
    ? tabBarContentWidth / tabCount
    : Number.POSITIVE_INFINITY;
  const { t } = useTranslation();
  const homeLabel = t('tabs.home');
  const agentsLabel = t('common.agents');
  const chatLabel = t('common.chat');
  const profileLabel = t('common.profile');
  // Each surviving tab keeps its own line count; reserve the tallest label.
  const homeLines = tabLabelLines(homeLabel, tabItemWidth, fontScale);
  const agentsLines = tabLabelLines(agentsLabel, tabItemWidth, fontScale);
  const chatLines = tabLabelLines(chatLabel, tabItemWidth, fontScale);
  const profileLines = tabLabelLines(profileLabel, tabItemWidth, fontScale);
  const labelLines = Math.max(homeLines, agentsLines, chatLines, profileLines) as 1 | 2;
  const showTabLabel = shouldShowTabLabel(fontScale);
  const labelState = useMemo(
    () => ({ showLabel: showTabLabel, labelLines }),
    [showTabLabel, labelLines]
  );
  const tabBarHeight = getEffectiveTabBarHeight({
    bottomInset: bottom,
    platform: Platform.OS,
    fontScale,
    showLabel: showTabLabel,
    labelLines,
  });
  const tabBarHorizontalInset = useMemo(
    () => getTabBarHorizontalInset({ left, right }),
    [left, right]
  );
  // The toaster sits above this navigator, so it cannot read the label context:
  // publish the bar it must clear, and withdraw it when the bar is off screen or
  // this navigator unmounts.
  useEffect(() => {
    publishRenderedTabBarHeight(hideTabs ? null : tabBarHeight);
    return () => {
      publishRenderedTabBarHeight(null);
    };
  }, [hideTabs, tabBarHeight]);
  const tabIconSize = getTabBarIconSize(fontScale);
  const tabBarButton = useCallback(
    (props: Parameters<typeof TabBarButton>[0]) => (
      <TabBarButton hiddenFromA11y={sheetOverTabs} {...props} />
    ),
    [sheetOverTabs]
  );
  const { organizationId, isLoaded: orgLoaded } = useOrganization();
  const { activeSessions, isLoading, isError } = useLiveAgentSessions({
    organizationId,
    enabled: orgLoaded,
  });
  const { attentionHydration, rows } = useActiveSessionAttention({ activeSessions, orgLoaded });
  // A `hold` row is not counted: while the ack store is still loading it
  // answers "not acked" for every raise, so the badge would appear and then
  // disappear as a restored ack lands. The shared filter is false for a held
  // row, which leaves the badge undefined until the phase settles.
  const needsInputCount = rows.filter(row => isActiveSessionNeedsInput(row)).length;
  const needsInputBadge =
    orgLoaded && !isLoading && !isError && needsInputCount > 0 ? needsInputCount : undefined;

  // The in-app consumer for an action another surface asked for: the URL rails
  // park one (`action-url-handler.ts`), and a completed StartAgent parks the
  // session it created. The consumer lives in `usePendingAppAction` and is
  // mounted here because this layout owns both the router and the live session
  // list — the destination is decided here and nowhere else.
  usePendingAppAction({
    attentionHydration,
    needsInputRows: rows,
    orgLoaded,
    isLoading,
    isError,
  });

  // The centered-state band ends at the tab bar's top edge, the region the bar
  // does not cover. The 16pt scroll-content gap (`TAB_SCREEN_BOTTOM_GAP`) is
  // breathing room for the last row of a scrolling list, not part of the
  // overlay; reserving it here shrank the band below the empty state's height
  // in a short landscape window and parked its second line and action behind
  // the bar (landscape spot defect e8).
  //
  // Publish the label decision so each tab screen clears the same height,
  // including the second line a narrow tab's label may need.
  const screenOptions = useMemo<TabsScreenOptions>(
    () => ({
      headerShown: false,
      // The row palette colours a destination inside a screen; a tab tint
      // says which tab is selected — a state, not a destination. One accent
      // per tab would put four accents on the bar and fight the rows below
      // it, and an icon-only recolour would disagree with `TabBarLabel`,
      // which draws its label from its own `text-foreground` /
      // `text-muted-foreground` classes and ignores the navigator tint.
      tabBarActiveTintColor: colors.foreground,
      tabBarInactiveTintColor: colors.mutedForeground,
      tabBarBackground: TabBarBackground,
      // The bar is absolutely positioned and Android's edge-to-edge window
      // does not resize for the IME, so the raised keyboard covers the bar's
      // lower half: the icons peek out above it with no label row under them
      // (explorer finding, agents-search-empty). The navigator's built-in
      // hide-on-keyboard steps the whole bar out of the IME's way instead of
      // leaving that clipped strip. The content clearance below the bar does
      // not change, so hiding and restoring it moves nothing.
      tabBarHideOnKeyboard: true,
      tabBarButton,
      tabBarIconStyle: TAB_BAR_ICON_STYLE,
      tabBarLabelPosition: 'below-icon',
      tabBarStyle: {
        backgroundColor: 'transparent',
        borderTopColor: 'transparent',
        borderTopWidth: 0,
        display: hideTabs ? 'none' : 'flex',
        elevation: 0,
        height: tabBarHeight,
        position: 'absolute',
        ...tabBarHorizontalInset,
      },
      tabBarShowLabel: showTabLabel,
    }),
    [
      colors.foreground,
      colors.mutedForeground,
      hideTabs,
      showTabLabel,
      tabBarButton,
      tabBarHeight,
      tabBarHorizontalInset,
    ]
  );
  const homeTabAccessibilityLabel = tabAccessibilityLabel(
    homeLabel,
    tabBarPosition('home'),
    tabCount
  );
  const agentsTabAccessibilityLabel = tabAccessibilityLabel(
    needsInputBadge
      ? `${agentsLabel}, ${needsInputBadge} ${t('agents.sessionRow.needsInput')}`
      : agentsLabel,
    tabBarPosition('agents'),
    tabCount
  );
  const chatTabAccessibilityLabel = tabAccessibilityLabel(
    chatLabel,
    tabBarPosition('chat'),
    tabCount
  );
  const profileTabAccessibilityLabel = tabAccessibilityLabel(profileLabel, tabCount, tabCount);
  const homeTabOptions = useMemo<BottomTabNavigationOptions>(
    () => ({
      title: homeLabel,
      tabBarAccessibilityLabel: homeTabAccessibilityLabel,
      tabBarLabel: ({ focused }) => (
        <TabBarLabel label={homeLabel} focused={focused} lines={homeLines} />
      ),
      tabBarIcon: ({ color, focused }) => (
        <House size={tabIconSize} color={color} strokeWidth={focused ? 2 : 1.5} />
      ),
    }),
    [homeLabel, homeLines, homeTabAccessibilityLabel, tabIconSize]
  );
  const agentsTabOptions = useMemo<BottomTabNavigationOptions>(
    () => ({
      title: agentsLabel,
      tabBarBadge: needsInputBadge,
      tabBarAccessibilityLabel: agentsTabAccessibilityLabel,
      tabBarLabel: ({ focused }) => (
        <TabBarLabel label={agentsLabel} focused={focused} lines={agentsLines} />
      ),
      tabBarIcon: ({ color, focused }) => (
        <Bot size={tabIconSize} color={color} strokeWidth={focused ? 2 : 1.5} />
      ),
    }),
    [agentsLabel, agentsLines, agentsTabAccessibilityLabel, needsInputBadge, tabIconSize]
  );
  const chatTabOptions = useMemo<BottomTabNavigationOptions>(
    () => ({
      title: chatLabel,
      tabBarAccessibilityLabel: chatTabAccessibilityLabel,
      tabBarLabel: ({ focused }) => (
        <TabBarLabel label={chatLabel} focused={focused} lines={chatLines} />
      ),
      tabBarIcon: ({ color, focused }) => (
        <MessageCircle size={tabIconSize} color={color} strokeWidth={focused ? 2 : 1.5} />
      ),
    }),
    [chatLabel, chatLines, chatTabAccessibilityLabel, tabIconSize]
  );
  const profileTabOptions = useMemo<BottomTabNavigationOptions>(
    () => ({
      title: profileLabel,
      tabBarAccessibilityLabel: profileTabAccessibilityLabel,
      tabBarLabel: ({ focused }) => (
        <TabBarLabel label={profileLabel} focused={focused} lines={profileLines} />
      ),
      tabBarIcon: ({ color, focused }) => (
        <UserRound size={tabIconSize} color={color} strokeWidth={focused ? 2 : 1.5} />
      ),
    }),
    [profileLabel, profileLines, profileTabAccessibilityLabel, tabIconSize]
  );
  const tabsLayout = (
    <StateSurfaceInsets bottomInset={hideTabs ? 0 : tabBarHeight}>
      <Tabs screenLayout={TabSwitchInputSettle} screenOptions={screenOptions}>
        <Tabs.Screen name="(0_home)" options={homeTabOptions} listeners={tabPressListeners} />
        <Tabs.Screen name="(2_agents)" options={agentsTabOptions} listeners={tabPressListeners} />
        <Tabs.Screen name="(4_chat)" options={chatTabOptions} listeners={tabPressListeners} />
        <Tabs.Screen name="(3_profile)" options={profileTabOptions} listeners={profileListeners} />
      </Tabs>
    </StateSurfaceInsets>
  );
  return (
    <TabBarLabelContext value={hideTabs ? null : labelState}>
      {tabsLayout}
      <SessionPreviewOverlay />
    </TabBarLabelContext>
  );
}
