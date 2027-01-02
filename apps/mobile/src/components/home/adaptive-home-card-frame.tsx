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

type FrameLayout = {
  key: 'live' | 'briefing';
  width: number | undefined;
  height: number;
};

export function AdaptiveHomeCardFrame({
  live,
  briefing,
  showBriefing,
}: Readonly<AdaptiveHomeCardFrameProps>) {
  const activeKey = showBriefing ? 'briefing' : 'live';
  // Keep the tallest card height seen across a switch between the two cards so
  // the frame does not collapse while the shorter card is drawn. A later
  // layout of the same card, a width change, or the live card standing alone
  // recomputes the height, so content, organization, or font-scale changes can
  // shrink the frame again instead of leaving permanent blank space.
  const [layout, setLayout] = useState<FrameLayout | undefined>(undefined);
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      if (!Number.isFinite(height) || height <= 0) {
        return;
      }
      const measuredWidth = Number.isFinite(width) && width > 0 ? width : undefined;
      setLayout(current => {
        const widthChanged =
          current?.width !== undefined &&
          measuredWidth !== undefined &&
          current.width !== measuredWidth;
        const sameCard = current?.key === activeKey;
        const standaloneLive =
          activeKey === 'live' && (briefing === undefined || briefing === null);
        const allowShrink = current === undefined || widthChanged || standaloneLive || sameCard;
        const nextHeight = allowShrink ? height : Math.max(current.height, height);
        if (
          current?.key === activeKey &&
          current.width === measuredWidth &&
          current.height === nextHeight
        ) {
          return current;
        }
        return { key: activeKey, width: measuredWidth, height: nextHeight };
      });
    },
    [activeKey, briefing]
  );

  return (
    // One padless card surface that holds the active card: the card owns its
    // rows' padding, so the surface carries none of its own. The measured
    // minimum height keeps the surface from shrinking when the shorter card is
    // drawn, and the active layer stretches to fill it.
    <Card
      padding="none"
      className="flex-row items-stretch"
      style={layout === undefined ? undefined : { minHeight: layout.height }}
      testID="home-card-frame"
    >
      <View key={activeKey} className="w-full shrink-0 self-stretch" testID="home-card-layer">
        {/* The measurement wrapper is not stretched to the reserved minimum,
            so it reports the card's natural height and can shrink it again. */}
        <View className="w-full" onLayout={handleLayout}>
          {showBriefing ? briefing : live}
        </View>
      </View>
    </Card>
  );
}
