declare const View: (props: { className?: string }) => unknown;
declare const Pressable: (props: {
  className?: string;
  hitSlop?: number | { top?: number; bottom?: number; left?: number; right?: number };
}) => unknown;
declare const cn: (...classes: unknown[]) => string;
declare const isActive: boolean;
declare const computedClassName: string;

export const accepted = [
  <View className="min-h-11 h-12" />,
  <Pressable className="min-h-[44px]" />,
  <Pressable className="h-13" />,
  <Pressable className="min-h-13" />,
  <Pressable className="h-full h-auto w-11" />,
  <Pressable className="min-h-11" hitSlop={4} />,
  <Pressable className="h-12" hitSlop={{ top: 1, bottom: 1 }} />,
  <Pressable className={computedClassName} />,
  <Pressable className={cn(computedClassName, isActive && computedClassName)} />,
];
