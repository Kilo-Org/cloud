declare function useRouter(): {
  push: (href: string) => void;
  replace: (href: string) => void;
  back: () => void;
};
declare function useSinglePushRoute(): (href: string) => void;
declare const Pressable: (props: { onPress?: () => void }) => unknown;
declare const CustomRow: (props: {
  onBrowse?: () => void;
  onManageProfiles?: () => void;
}) => unknown;
declare const isActive: boolean;

export function DirectPushScreen() {
  const router = useRouter();
  const pushOnce = useSinglePushRoute();
  const nav = useRouter();
  const { push } = useRouter();
  const { push: pushRoute } = useRouter();
  return (
    <>
      <Pressable onPress={() => router.push('/a')} /> // reported
      <Pressable
        onPress={() => {
          router.push('/b'); // reported
        }}
      />
      <Pressable
        onPress={
          isActive
            ? () => router.push('/c') // reported
            : () => router.replace('/d')
        }
      />
      <Pressable onPress={() => nav.push('/e')} /> // reported
      <Pressable onPress={() => useRouter().push('/f')} /> // reported
      <Pressable
        onPress={() => {
          pushOnce('/g');
          router.push('/h'); // reported
        }}
      />
      <Pressable onPress={() => isActive && router.push('/i')} /> // reported
      <Pressable onPress={() => push('/destructured')} /> // reported
      <Pressable onPress={() => pushRoute('/aliased')} /> // reported
      <Pressable
        onPress={() => {
          void (async () => {
            const { router: dynamicRouter } = await import('expo-router');
            dynamicRouter.push('/dynamic'); // reported
          })();
        }}
      />
      <CustomRow onBrowse={() => router.push('/browse')} /> // reported
      <CustomRow onManageProfiles={() => pushRoute('/profiles')} /> // reported
    </>
  );
}
