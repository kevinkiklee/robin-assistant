import { standardLocators } from './generic.ts';
import type { Recipe } from './types.ts';

// Bot tokens are 3 dot-separated base64url segments (~70+ chars); OAuth client secrets are 32 chars.
const shape = /^(?:[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{32})$/;

export const discord: Recipe = {
  provider: 'discord',
  modes: ['create', 'rotate'],
  billing: 'free',
  startUrl: 'https://discord.com/developers/applications',
  steps: [
    'Open the start URL and open the target application → Bot (or OAuth2 for client secret). If it shows login/2FA, ask the operator to sign in.',
    'For a brand-new bot with no live token yet, auto-create without pausing; resetting an existing live bot token invalidates it immediately (destructive roll) — pause for operator OK before clicking Reset Token.',
    'Then: pre-arm prep → `robin secret arm --tab <id>` → click Create/Reset Token → capture → `robin secret set <NAME> --from-clipboard` → close the tab.',
    'If delivering to Robin `.env`, run `robin secret restart`.',
  ],
  shape,
  defaultName: 'DISCORD_BOT_TOKEN',
  target: { kind: 'robin-env', var: 'DISCORD_BOT_TOKEN' },
  rotate: 'roll',
  ...standardLocators(shape),
};
