function useLocalSearchParams<T>(): T {
  return {} as T;
}

export default function CustomHookScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const label = id.trim();
  return label;
}
