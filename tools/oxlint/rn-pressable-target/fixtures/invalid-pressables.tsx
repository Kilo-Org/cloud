import { Pressable, View } from 'react-native';

const TOUCH_TARGET_CLASS = 'min-h-[44px]';
const ROW_TARGET_CLASS = 'min-h-[48px]';

export function InvalidPressables({ active, disabled }: { active: boolean; disabled: boolean }) {
  return (
    <View>
      <Pressable className="min-h-11 items-center justify-center" /> {/* reported */}
      <Pressable className="h-12 w-48 items-center justify-center" /> {/* reported */}
      <Pressable className="min-h-9 flex-row items-center" /> {/* reported */}
      <Pressable className="active:opacity-70 sm:min-h-12 px-4" /> {/* reported */}
      <Pressable className={active ? 'min-h-11' : 'min-h-13'} /> {/* reported */}
      <Pressable className={active && 'h-10'} /> {/* reported */}
      <Pressable className={cn('flex-row', active ? 'h-10' : 'min-h-13')} /> {/* reported */}
      <Pressable className={`min-h-12 ${active ? 'px-2' : 'px-3'}`} /> {/* reported */}
      <Pressable style={{ width: 10 }} className="min-h-11 w-11" /> {/* reported */}
      <Pressable className={cn('p-2', disabled ? 'min-h-12' : 'p-3')} /> {/* reported */}
    </View>
  );
}

export function AllowedInSameFile() {
  return (
    <View>
      <Pressable className="min-h-13 items-center" />
      <Pressable className="min-h-[44px] items-center" />
      <Pressable className={TOUCH_TARGET_CLASS} />
      <Pressable className={ROW_TARGET_CLASS} />
    </View>
  );
}
