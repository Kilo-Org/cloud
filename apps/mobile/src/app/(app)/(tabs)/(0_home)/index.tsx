import { HomeScreen, HostedHome } from '@/components/home/home-screen';
import { useAuth } from '@/lib/auth/auth-context';

export default function Home() {
  const { utsUserId } = useAuth();
  return utsUserId === undefined ? <HomeScreen /> : <HostedHome />;
}
