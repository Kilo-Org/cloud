import { type Href } from 'expo-router';

declare const id: string;

const href = `/(app)/items/${id}` as Href;

export { href };
