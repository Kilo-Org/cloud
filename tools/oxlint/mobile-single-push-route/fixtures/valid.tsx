declare function useRouter(): {
  push: (href: string) => void;
  replace: (href: string) => void;
  back: () => void;
};
declare function useSinglePushRoute(): (href: string) => void;
declare function pushAgentHrefOnce(href: string): void;
declare function pushAgentSessionOnce(sessionId: string): void;
declare function useNavigation(): { push: (href: string) => void };
declare function useEffect(effect: () => void): void;
declare const Pressable: (props: {
  onPress?: () => void;
  onLongPress?: () => void;
  onPressOut?: () => void;
}) => unknown;
declare const CustomRow: (props: {
  onBrowse?: () => void;
  onManageProfiles?: () => void;
}) => unknown;
declare const isActive: boolean;
declare const items: string[];
declare const push: string;

export function GuardedPushScreen() {
  const router = useRouter();
  const navigation = useNavigation();
  const { push: pushFromUseRouter } = useRouter();
  const { push: pushFromNavigation } = useNavigation();
  const { push } = useRouter();
  const { [push]: localPushBinding } = useRouter();
  const pushOnce = useSinglePushRoute();
  const pushFromHook = useSinglePushRoute();
  const pushAgentHrefOnce = (href: string) => {
    router.push(href);
  };

  useEffect(() => {
    router.push('/effect');
  });

  const openDynamicRoute = async () => {
    const { router: dynamicRouter } = await import('expo-router');
    dynamicRouter.push('/dynamic-helper');
  };
  void openDynamicRoute;

  const goToDetail = () => {
    pushFromUseRouter('/helper-destructured');
    router.push('/helper');
  };

  const openComputedBinding = () => {
    localPushBinding('/computed-binding');
  };

  return (
    <>
      <Pressable onPress={() => pushOnce('/a')} />
      <Pressable onPress={() => pushFromHook('/b')} />
      <Pressable onPress={() => pushAgentHrefOnce('/c')} />
      <Pressable onPress={() => pushAgentSessionOnce('session')} />
      <Pressable onPress={() => router.replace('/d')} />
      <Pressable onPress={() => router.back()} />
      <Pressable onPress={() => items.push('/e')} />
      <Pressable onPress={() => localPushBinding('/computed')} />
      <Pressable onPress={openComputedBinding} />
      <Pressable
        onPress={async () => {
          const { [router]: computedRouter } = await import('expo-router');
          computedRouter.push('/computed-dynamic-helper');
        }}
      />
      <Pressable onPress={() => navigation.push('/f')} />
      <Pressable onPress={() => pushFromNavigation('/f-nav')} />
      <Pressable onPress={isActive ? () => pushOnce('/g') : () => router.replace('/h')} />
      <Pressable
        onPress={() => {
          pushOnce('/i');
          pushAgentHrefOnce('/j');
        }}
      />
      <Pressable onPress={goToDetail} />
      <CustomRow onBrowse={() => pushOnce('/browse')} />
      <CustomRow onManageProfiles={() => router.replace('/profiles')} />
      <Pressable
        onPress={() => pushOnce('/k')}
        onLongPress={() => router.push('/long-press')}
        onPressOut={() => router.push('/press-out')}
      />
    </>
  );
}
