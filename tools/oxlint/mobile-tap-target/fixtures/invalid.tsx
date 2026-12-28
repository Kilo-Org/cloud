declare const cn: (...classes: unknown[]) => string;
declare const isActive: boolean;
declare const conditionalClass: string;
declare const step: string;

export const flagged = [
  <Pressable className="min-h-11" />, // reported
  <Pressable className="h-12 items-center" />, // reported
  <Pressable className="min-h-12 flex-row" />, // reported
  <Pressable className={cn('min-h-11 flex-row', isActive && 'bg-primary')} />, // reported
  <Pressable className={isActive ? 'h-11' : 'h-12'} />, // reported
  <Pressable className={isActive && 'min-h-11'} />, // reported
  <Pressable className={`min-h-11 ${conditionalClass}`} />, // reported
  <Pressable className="h-11 min-h-12" />, // reported
  <Pressable className="h-[32px]" />, // reported
  <Pressable className="min-h-[28px]" />, // reported
  <Pressable className="min-h-11" hitSlop={0} />, // reported
  <Pressable className="min-h-11" hitSlop={1} />, // reported
  <Pressable className="h-12" hitSlop={{ top: 1, bottom: 1 }} />, // reported
  <Pressable className="min-h-11" hitSlop={{ left: 4, right: 4 }} />, // reported
  <Pressable className="h-[32px]" hitSlop={6} />, // reported
  <Pressable className="h-[42px]" hitSlop={1} />, // reported
  <Pressable className="h-12" hitSlop={{ top: 2 }} />, // reported
  <Pressable className={`${isActive ? 'h-11' : 'h-13'}`} />, // reported
  <Pressable className={`h-1${step} h-11`} />, // reported
  <Pressable className={`h-11 ${step}`} />, // reported
  <Pressable className={`${step} h-11`} />, // reported
  <Pressable className={`${'h-11'}`} />, // reported
  <Pressable className={`${'h'}-11`} />, // reported
  <Pressable className={`h-1${'1'}`} />, // reported
];
