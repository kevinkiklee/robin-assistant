import { anthropic } from './anthropic.ts';
import { cloudflare } from './cloudflare.ts';
import { discord } from './discord.ts';
import { gcp } from './gcp.ts';
import { github } from './github.ts';
import { google } from './google.ts';
import { linear } from './linear.ts';
import { neon } from './neon.ts';
import { resend } from './resend.ts';
import type { Recipe } from './types.ts';
import { vercel } from './vercel.ts';

export {
  buildBaselineScript,
  buildBlindScripts,
  buildCopyNowScript,
  buildInspectScript,
  buildLocateScript,
  scriptHashes,
  toArrowFunction,
} from './generic.ts';
export type { CliMintOpts, CliMintSpec, Recipe } from './types.ts';

const ALL: Recipe[] = [
  cloudflare,
  linear,
  anthropic,
  google,
  vercel,
  gcp,
  github,
  resend,
  discord,
  neon,
];
const PLACEHOLDER = 'FILL IN';

const ready = (r: Recipe): boolean => !r.steps.some((s) => s.includes(PLACEHOLDER));

export function getRecipe(provider: string): Recipe | undefined {
  return listRecipes().find((r) => r.provider === provider);
}

export function listRecipes(): Recipe[] {
  return ALL.filter(ready);
}
