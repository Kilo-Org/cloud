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
declare const isActive: boolean;
declare const items: string[];

export function GuardedPushScreen() {
  const router = useRouter();
  const navigation = useNavigation();
  const pushOnce = useSinglePushRoute();
  const pushAgentHrefOnce = (href: string) => {
    router.push(href);
  };

  useEffect(() => {
    router.push('/effect');
  });

  const goToDetail = () => {
    router.push('/helper');
  };

  return (
    <>
      <Pressable onPress={() => pushOnce('/a')} />
      <Pressable onPress={() => useSinglePushRoute()('/b')} />
      <Pressable onPress={() => pushAgentHrefOnce('/c')} />
      <Pressable onPress={() => pushAgentSessionOnce('session')} />
      <Pressable onPress={() => router.replace('/d')} />
      <Pressable onPress={() => router.back()} />
      <Pressable onPress={() => items.push('/e')} />
      <Pressable onPress={() => navigation.push('/f')} />
      <Pressable onPress={isActive ? () => pushOnce('/g') : () => router.replace('/h')} />
      <Pressable
        onPress={() => {
          pushOnce('/i');
          pushAgentHrefOnce('/j');
        }}
      />
      <Pressable onPress={goToDetail} />
      <Pressable
        onPress={() => pushOnce('/k')}
        onLongPress={() => router.push('/long-press')}
        onPressOut={() => router.push('/press-out')}
      />
    </>
  );
}
