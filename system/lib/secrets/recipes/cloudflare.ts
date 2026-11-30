import { standardLocators } from './generic.ts';
import type { Recipe } from './types.ts';

// Classic tokens are 40 chars; newer ones carry a short lowercase prefix and run longer.
const shape = /^[A-Za-z0-9_-]{40,64}$/;

export const cloudflare: Recipe = {
  provider: 'cloudflare',
  modes: ['create', 'rotate'],
  billing: 'free',
  anchorButton: /reveal/i,
  startUrl: 'https://dash.cloudflare.com/profile/api-tokens',
  steps: [
    'Open the start URL. If it redirects to /login, stop and ask the operator to sign in (never enter credentials).',
    'For `create` (new token, free): click Create Token, choose the template/permissions, name it with the dashboard key name, and auto-create without pausing for OK (pre-arm prep → `robin secret arm --tab <id>` → click Create Token → capture with `copyNow` / `locateCopy` → `robin secret set <NAME> --from-clipboard`).',
    "For `rotate` (Roll — destructive: the old value dies at once): locate the target token in the dashboard by name (if several tokens share a name, list the names and permissions shown on the page and ask the operator which to roll — never read local token files or run `curl`), open that row's Actions menu → Roll, and pause for operator OK naming the token before confirming Roll.",
    'After OK to roll: pre-arm prep → `robin secret arm --tab <id>` → click Roll → capture with `copyNow` / `locateCopy` → `robin secret set CLOUDFLARE_API_TOKEN --from-clipboard`. The new token is shown MASKED with "Reveal value" and "Copy to clipboard" side by side (verified 2026-11-13); scripts anchor on the Reveal button, never the curl example\'s "Copy". If automated capture fails, run `inspectReveal`, then `robin secret set CLOUDFLARE_API_TOKEN --wait`.',
    'Close the tab. Use `--to` or `robin secret deliver` to deliver the token to any target file.',
  ],
  shape,
  defaultName: 'CLOUDFLARE_API_TOKEN',
  rotate: 'roll',
  ...standardLocators(shape, { anchorButton: /reveal/i }),
};
