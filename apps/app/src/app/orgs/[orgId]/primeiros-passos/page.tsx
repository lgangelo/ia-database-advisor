import type { Metadata } from 'next';
import { Onboarding } from './Onboarding';

export const metadata: Metadata = { title: 'Primeiros passos' };

export default function OnboardingPage() {
  return <Onboarding />;
}
