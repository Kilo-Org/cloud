import { useLocalSearchParams } from 'expo-router';

export default function CatchAllScreen() {
  const { identity } = useLocalSearchParams<{ identity: string }>();
  const joined = `${identity}`;
  return joined;
}
