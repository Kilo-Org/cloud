export const InvalidReducedMotion = () => (
  <View>
    {/* reported */}
    <Animated.View entering={FadeIn.duration(200)}>
      <Text>enter</Text>
    </Animated.View>
    {/* reported */}
    <Animated.View exiting={FadeOut.duration(150)}>
      <Text>exit</Text>
    </Animated.View>
    {/* reported */}
    <Animated.View layout={LinearTransition}>
      <Text>layout</Text>
    </Animated.View>
    {/* reported */}
    <Animated.Text entering={FadeIn}>
      <Text>animate another component</Text>
    </Animated.Text>
    {/* reported */}
    <Animated.View entering>
      <Text>boolean shorthand</Text>
    </Animated.View>
  </View>
);
