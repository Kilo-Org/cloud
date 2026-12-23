import { readPaymentReturnUrl } from '@/lib/payment-return-url';
import TopUpSuccessClient from './TopUpSuccessClient';

export default async function TopUpSuccessPage() {
  const returnUrl = await readPaymentReturnUrl();
  return <TopUpSuccessClient returnUrl={returnUrl} />;
}
