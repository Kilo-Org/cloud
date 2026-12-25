import { Pressable, View } from 'react-native';

const TOUCH_TARGET_CLASS = 'min-h-[44px]';
const ROW_TARGET_CLASS = 'min-h-[48px]';
const COMPACT_CLASS = 'min-h-9';

export function ValidPressables({ active, disabled }: { active: boolean; disabled: boolean }) {
  return (
    <View>
      <Pressable className="min-h-13 items-center justify-center" />
      <Pressable className="h-13 w-13 items-center justify-center" />
      <Pressable className="min-h-[44px] items-center justify-center" />
      <Pressable className="h-[48px] w-[48px]" />
      <Pressable className="min-h-11 items-center" hitSlop={8} />
      <Pressable className="min-h-9 items-center" hitSlop={{ top: 8, bottom: 8 }} />
      <Pressable className="h-12 items-center" hitSlop={12} />
      <Pressable className={TOUCH_TARGET_CLASS} />
      <Pressable className={ROW_TARGET_CLASS} />
      <Pressable className={COMPACT_CLASS} />
      <Pressable className={cn(TOUCH_TARGET_CLASS, 'flex-row items-center')} />
      <Pressable className={cn(COMPACT_CLASS, active && 'opacity-70')} />
      <Pressable className={`${ROW_TARGET_CLASS} active:opacity-70`} />
      <Pressable className="h-full w-full" />
      <Pressable className="h-auto min-h-full" />
      <Pressable className="h-1/2 w-1/2" />
      <Pressable className="max-h-12" />
      <Pressable className="min-h-13 items-center" disabled={disabled} />
      <View className="h-12 min-h-11" />
      <Pressable className="p-2 min-w-11" />
    </View>
  );
}
