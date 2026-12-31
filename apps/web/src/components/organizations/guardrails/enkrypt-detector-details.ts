import type { EnkryptDetectorId, EnkryptPiiGroup } from '@kilocode/db/schema-types';

export type DetectorDetails = { label: string; description: string };

export const DETECTOR_DETAILS: Record<EnkryptDetectorId, DetectorDetails> = {
  injection_attack: {
    label: 'Prompt injection',
    description: 'Detects attempts to override instructions or jailbreak the model.',
  },
  pii: {
    label: 'Personal data and credentials',
    description:
      'Checks every input, including tool results, for the types of personal data and credentials you select.',
  },
  keyword_detector: {
    label: 'Banned keywords',
    description: 'Detects inputs that contain any keyword you list.',
  },
  topic_detector: {
    label: 'Topics',
    description: 'Flags inputs about any topic you list.',
  },
  policy_violation: {
    label: 'Policy violation',
    description: 'Flags inputs that break your organization policy, written as text or rules.',
  },
  toxicity: {
    label: 'Toxicity',
    description: 'Detects toxic, insulting, threatening, or hateful language.',
  },
  nsfw: {
    label: 'NSFW',
    description: 'Detects sexual or otherwise not-safe-for-work content.',
  },
  bias: {
    label: 'Bias',
    description: 'Detects biased or discriminatory language.',
  },
  sponge_attack: {
    label: 'Sponge attack',
    description: 'Detects inputs crafted to waste model compute.',
  },
};

export const PII_GROUP_DETAILS: Record<EnkryptPiiGroup, DetectorDetails> = {
  api_key: { label: 'API keys', description: 'API keys, access tokens and AWS secret keys.' },
  credentials: {
    label: 'Credentials',
    description:
      'Private keys, recovery codes and database connection strings. Standalone passwords are excluded.',
  },
  personal_info: {
    label: 'Personal information',
    description: 'First and last names.',
  },
  contact_info: { label: 'Contact information', description: 'Email addresses and phone numbers.' },
};
