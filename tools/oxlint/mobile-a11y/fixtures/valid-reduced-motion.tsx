export const ValidReducedMotion = () => (
  <View>
    <Animated.View entering={reducedMotion ? undefined : FadeIn.duration(200)}>
      <Text>conditional</Text>
    </Animated.View>
    <Animated.View exiting={selectReducedMotionEntrance(reducedMotion, FadeOut.duration(100))}>
      <Text>helper</Text>
    </Animated.View>
    <Animated.View
      layout={reducedMotion || !animateLayout ? undefined : LinearTransition.duration(200)}
    >
      <Text>layout conditional</Text>
    </Animated.View>
    <Animated.View entering={!reducedMotion ? FadeIn.duration(200) : undefined}>
      <Text>inverted conditional</Text>
    </Animated.View>
    <Animated.View className="gap-2">
      <Text>no animation props</Text>
    </Animated.View>
    <View entering={FadeIn.duration(200)}>
      <Text>not an Animated component</Text>
    </View>
  </View>
);
