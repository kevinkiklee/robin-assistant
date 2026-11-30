import { standardLocators } from './generic.ts';
import type { Recipe } from './types.ts';

const shape = /^lin_api_[A-Za-z0-9]{20,}$/;

export const linear: Recipe = {
  provider: 'linear',
  modes: ['create', 'rotate'],
  billing: 'free',
  startUrl: 'https://linear.app/settings/account/security',
  steps: [
    'Open the start URL (it redirects into the workspace settings). If it lands on a sign-in page, stop and ask the operator to sign in (never enter credentials).',
    'Under the personal API keys section, click New API key, name it with the dashboard key name `robin secret begin` printed, and select the requested permissions/scopes.',
    'Free personal API key: auto-create without pausing for OK (run pre-arm prep with baseline → `robin secret arm --tab <id>` → click Create → capture with `copyNow` / `locateCopy` → `robin secret set LINEAR_API_KEY --from-clipboard`). If automated capture fails, run `inspectReveal`, then `robin secret set LINEAR_API_KEY --wait`.',
    'Close the tab, then `robin secret restart` (Robin reads LINEAR_API_KEY).',
    'Rotation: list the API key NAMES (never values) and ask the operator which old key to revoke, or keep. Revoking needs its own OK.',
  ],
  shape,
  defaultName: 'LINEAR_API_KEY',
  target: { kind: 'robin-env', var: 'LINEAR_API_KEY' },
  rotate: 'create-revoke',
  ...standardLocators(shape),
};
