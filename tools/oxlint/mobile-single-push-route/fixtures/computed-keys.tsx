declare function useRouter(): {
  push: (href: string) => void;
};
declare const Pressable: (props: { onPress?: () => void }) => unknown;
declare const push: string;
declare const router: string;

export function ComputedKeyBindingsScreen() {
  const { [push]: localPushBinding } = useRouter();
  return (
    <>
      <Pressable onPress={() => localPushBinding('/computed')} />
      <Pressable
        onPress={async () => {
          const { [router]: computedRouter } = await import('expo-router');
          computedRouter.push('/computed-dynamic');
        }}
      />
    </>
  );
}
