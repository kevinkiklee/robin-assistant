import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { type ModelsConfig, modelsSchema, type Policies, policiesSchema } from './schema.ts';

const POLICIES_CACHE_MAX = 32;
const policiesCache = new Map<string, { sig: string; value: Policies }>();

function fileStatSig(file: string): string | null {
  try {
    const st = statSync(file, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

export function loadPolicies(userDataDir: string): Policies {
  const file = join(userDataDir, 'config', 'policies.yaml');
  const sig = fileStatSig(file);
  if (sig !== null) {
    const cached = policiesCache.get(file);
    if (cached && cached.sig === sig) return cached.value;
  } else {
    policiesCache.delete(file);
  }
  let raw: unknown = {};
  if (sig !== null) {
    const text = readFileSync(file, 'utf8');
    raw = parseYaml(text) ?? {};
  }
  const parsed = policiesSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid policies.yaml: ${issues}`);
  }
  if (sig !== null) {
    if (policiesCache.size >= POLICIES_CACHE_MAX && !policiesCache.has(file)) {
      const oldest = policiesCache.keys().next().value;
      if (oldest !== undefined) policiesCache.delete(oldest);
    }
    policiesCache.set(file, { sig, value: parsed.data });
  }
  return parsed.data;
}

export function loadModels(userDataDir: string): ModelsConfig {
  const file = join(userDataDir, 'config', 'models.yaml');
  let raw: unknown = {};
  if (existsSync(file)) {
    raw = parseYaml(readFileSync(file, 'utf8')) ?? {};
  }
  const parsed = modelsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Invalid models.yaml: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  return parsed.data;
}
