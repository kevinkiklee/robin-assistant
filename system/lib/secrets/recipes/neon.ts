import { standardLocators } from './generic.ts';
import type { Recipe } from './types.ts';

const shape = /^(?:napi_[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{40,})$/;

export const neon: Recipe = {
  provider: 'neon',
  modes: ['create', 'rotate'],
  billing: 'free',
  startUrl: 'https://console.neon.tech/app/settings/api-keys',
  steps: [
    'Open the start URL. If it shows login/SSO, stop and ask the operator to sign in (never enter credentials).',
    'Click Create new API key and fill Name with the dashboard key name `robin secret begin` printed.',
    'Free key on existing account: auto-create without pausing for OK (pre-arm prep → `robin secret arm --tab <id>` → click Create → capture → `robin secret set <NAME> --from-clipboard`).',
    'Close the tab.',
    'Rotation: list the existing key NAMES (never values) and ask the operator which old key to revoke, or keep. Revoking needs its own OK.',
  ],
  shape,
  defaultName: 'NEON_API_KEY',
  rotate: 'create-revoke',
  ...standardLocators(shape),
};
