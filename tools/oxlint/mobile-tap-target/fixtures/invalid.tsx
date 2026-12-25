declare const cn: (...classes: unknown[]) => string;
declare const isActive: boolean;
declare const conditionalClass: string;

export const flagged = [
  <Pressable className="min-h-11" />, // reported
  <Pressable className="h-12 items-center" />, // reported
  <Pressable className="min-h-12 flex-row" />, // reported
  <Pressable className={cn('min-h-11 flex-row', isActive && 'bg-primary')} />, // reported
  <Pressable className={isActive ? 'h-11' : 'h-12'} />, // reported
  <Pressable className={isActive && 'min-h-11'} />, // reported
  <Pressable className={`min-h-11 ${conditionalClass}`} />, // reported
  <Pressable className="h-11 min-h-12" />, // reported
];
