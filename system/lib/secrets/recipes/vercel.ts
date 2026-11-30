import { standardLocators } from './generic.ts';
import type { Recipe } from './types.ts';

const shape = /^[A-Za-z0-9_]{24,}$/;

export const vercel: Recipe = {
  provider: 'vercel',
  modes: ['create', 'rotate'],
  billing: 'free',
  startUrl: 'https://vercel.com/account/tokens',
  steps: [
    'Open the start URL. If it redirects to login/SSO, stop and ask the operator to sign in (never enter credentials).',
    'Fill Token Name with the dashboard key name `robin secret begin` printed, choose the requested Scope and Expiration.',
    'Free account token: auto-create without pausing for OK (run pre-arm prep → `robin secret arm --tab <id>` → click Create → capture → `robin secret set <NAME> --from-clipboard`).',
    'Close the tab.',
    'Rotation: list the existing token NAMES (never values) and ask the operator which old token to delete, or keep. Deleting needs its own OK.',
  ],
  shape,
  defaultName: 'VERCEL_TOKEN',
  rotate: 'create-revoke',
  ...standardLocators(shape),
};
