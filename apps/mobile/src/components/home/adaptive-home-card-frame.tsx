import { type ReactNode, useCallback, useState } from 'react';
import { type LayoutChangeEvent, Pressable, View } from 'react-native';

import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';

type AdaptiveHomeCardFrameProps = {
  live: ReactNode;
  briefing?: ReactNode;
  showBriefing: boolean;
};

type CardControlProps = Omit<React.ComponentProps<typeof Pressable>, 'className' | 'children'> & {
  className?: string;
  children?: ReactNode;
};

/** The press target every control of these two cards renders. */
export function CardControl({ className, children, ...pressProps }: CardControlProps) {
  return (
    <Pressable className={cn('active:opacity-70', className)} {...pressProps}>
      {children}
    </Pressable>
  );
}

export function AdaptiveHomeCardFrame({
  live,
  briefing,
  showBriefing,
}: Readonly<AdaptiveHomeCardFrameProps>) {
  // Keep the tallest card height seen so switching between the two cards, or
  // settling from the skeleton to an empty state, never shrinks the frame.
  const [reservedHeight, setReservedHeight] = useState<number | undefined>(undefined);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const { height } = event.nativeEvent.layout;
    if (!Number.isFinite(height) || height <= 0) {
      return;
    }
    setReservedHeight(current => (current === undefined || height > current ? height : current));
  }, []);

  return (
    // One padless card surface that holds the active card: the card owns its
    // rows' padding, so the surface carries none of its own. The measured
    // minimum height keeps the surface from shrinking when the shorter card is
    // drawn, and the active layer stretches to fill it.
    <Card
      padding="none"
      className="flex-row items-stretch"
      style={reservedHeight === undefined ? undefined : { minHeight: reservedHeight }}
      testID="home-card-frame"
    >
      <View
        key={showBriefing ? 'briefing' : 'live'}
        className="w-full shrink-0 self-stretch"
        onLayout={handleLayout}
      >
        {showBriefing ? briefing : live}
      </View>
    </Card>
  );
}
