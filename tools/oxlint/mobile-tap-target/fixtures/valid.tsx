declare const View: (props: { className?: string }) => unknown;
declare const Pressable: (props: {
  className?: string;
  hitSlop?: number | { top?: number; bottom?: number; left?: number; right?: number };
}) => unknown;
declare const cn: (...classes: unknown[]) => string;
declare const isActive: boolean;
declare const computedClassName: string;
declare const dynamicHitSlop: number;
declare const step: string;

export const accepted = [
  <View className="min-h-11 h-12" />,
  <Pressable className="min-h-[44px]" />,
  <Pressable className="h-[44px]" />,
  <Pressable className="h-13" />,
  <Pressable className="min-h-13" />,
  <Pressable className="h-full h-auto w-11" />,
  <Pressable className="min-h-11" hitSlop={4} />,
  <Pressable className="h-12" hitSlop={2} />,
  <Pressable className="h-12" hitSlop={{ top: 2, bottom: 2 }} />,
  <Pressable className="h-11" hitSlop={3} />,
  <Pressable className="min-h-11" hitSlop={{ top: 3, bottom: 3 }} />,
  <Pressable className="h-11" hitSlop={dynamicHitSlop} />,
  <Pressable className="h-[32px]" hitSlop={7} />,
  <Pressable className="h-[42px]" hitSlop={2} />,
  <Pressable className="min-h-[42px]" hitSlop={{ top: 2, bottom: 2 }} />,
  <Pressable className={computedClassName} />,
  <Pressable className={cn(computedClassName, isActive && computedClassName)} />,
  <Pressable className={`h-1${step}`} />,
  <Pressable className={`h-11${step}`} />,
  <Pressable className={`${step}h-11`} />,
  <Pressable className={`h-1${'3'}`} />,
  <Pressable className={`${'h-11'}px`} />,
  <Pressable className={`${'h'}-13`} />,
  <Pressable className={`x${'h-11'}`} />,
];
