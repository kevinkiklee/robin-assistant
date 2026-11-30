import { standardLocators } from './generic.ts';
import type { Recipe } from './types.ts';

const shape = /^(?:github_pat_[A-Za-z0-9_]{20,}|ghp_[A-Za-z0-9]{20,})$/;

export const github: Recipe = {
  provider: 'github',
  modes: ['create', 'rotate'],
  billing: 'free',
  startUrl: 'https://github.com/settings/personal-access-tokens/new',
  steps: [
    'Open the start URL. If GitHub prompts for login, passkey, or sudo password, stop and ask the operator to complete auth (never enter credentials).',
    'Fill Token name with the dashboard key name `robin secret begin` printed, select the requested repository access and minimal permissions.',
    'Free personal access token: auto-create without pausing for OK (run pre-arm prep with baseline → `robin secret arm --tab <id>` → click Generate token → capture → `robin secret set <NAME> --from-clipboard`).',
    'Close the tab.',
    'Rotation: list the existing token NAMES (never values) and ask the operator which old token to revoke, or keep. Revoking needs its own OK.',
  ],
  shape,
  defaultName: 'GITHUB_TOKEN',
  rotate: 'create-revoke',
  ...standardLocators(shape),
};
