import { standardLocators } from './generic.ts';
import type { Recipe } from './types.ts';

const shape = /^re_[A-Za-z0-9_]{20,}$/;

export const resend: Recipe = {
  provider: 'resend',
  modes: ['create', 'rotate'],
  billing: 'free',
  startUrl: 'https://resend.com/api-keys',
  steps: [
    'Open the start URL. If it shows sign-in, stop and ask the operator to sign in (never enter credentials).',
    'Click Create API Key, fill Name with the dashboard key name `robin secret begin` printed, and select the requested permission/domain.',
    'Free key on existing account: auto-create without pausing for OK (pre-arm prep → `robin secret arm --tab <id>` → click Add/Create → capture → `robin secret set <NAME> --from-clipboard`).',
    'Close the tab.',
    'Rotation: list the existing key NAMES (never values) and ask the operator which old key to revoke, or keep. Revoking needs its own OK.',
  ],
  shape,
  defaultName: 'RESEND_API_KEY',
  rotate: 'create-revoke',
  ...standardLocators(shape),
};
