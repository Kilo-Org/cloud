import { type Href, useLocalSearchParams } from 'expo-router';

import { ChatScreen } from '@/components/chat/chat-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { parseParam } from '@/lib/route-params';

export default function ChatConversation() {
  const { id: rawId } = useLocalSearchParams<{ id: string }>();
  const id = parseParam(rawId);
  if (id === null) {
    return <InvalidRouteState backTo={'/(app)/(tabs)/(4_chat)' as Href} />;
  }
  return <ChatScreen opened={id} />;
}
