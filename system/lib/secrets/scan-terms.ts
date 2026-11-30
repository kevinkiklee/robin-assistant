// Writes private-scan's host cache (`secretsPaths().scanTerms`) from the
// secrets `.env`. Only code that runs outside Claude Code's OS sandbox calls
// this (the daemon at startup, `robin secret …`); a sandboxed scan reads the
// cache instead of the read-denied `.env`. The derivation lives once, in the
// plain-JS `system/scripts/private-scan-terms.mjs` the git hooks run; it is
// loaded by path at runtime because the build emits only `system/**/*.ts`.

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as ScanTerms from '../../scripts/private-scan-terms.mjs';

/** `system/lib/secrets/` (tsx) and `dist/lib/secrets/` (built) are both three levels below the repo. */
function scanTermsModuleUrl(): string {
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  return pathToFileURL(join(repo, 'system', 'scripts', 'private-scan-terms.mjs')).href;
}

/**
 * Rewrites the cache from the secrets `.env` (hosts only). Throws when the
 * `.env` exists but can't be read, leaving any existing cache as it was.
 */
export async function refreshScanTermsCache(
  userData: string,
): Promise<{ path: string; hosts: number }> {
  const mod = (await import(scanTermsModuleUrl())) as typeof ScanTerms;
  return mod.writeScanTermsCache(userData);
}
