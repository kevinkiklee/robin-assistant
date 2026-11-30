import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { resolveUserDataDir } from '../paths.ts';

export const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no i,l,o,0,1
export const SLUG_SUFFIX_LENGTH = 6;
// Raw slug cap. The public slug is `<slug>-<URL_HASH_LENGTH hex>` (+1 dash) and
// every server caps the public slug at 80 chars, so the raw slug stops at 69.
export const SLUG_MAX_LENGTH = 69;
export const COLLISION_RETRY_LIMIT = 5;

/**
 * Length (hex chars) of the unguessability hash appended to every public page
 * URL: `/pages/<slug>-<hash>` on the publish host. 10 hex chars = 40 bits — enough that URLs
 * can't be enumerated, short enough to stay readable. Derived per-slug via
 * HMAC-SHA256 keyed by PUBLISH_URL_SECRET, so the same slug always republishes
 * to the same URL.
 */
export const URL_HASH_LENGTH = 10;

export const ASSET_CONCURRENCY = 8;
export const ASSET_MAX_BYTES = 10 * 1024 * 1024;
export const ASSETS_PER_PAGE_MAX = 200;
export const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
]);

export const MARKDOWN_SOURCE_MAX_BYTES = 2 * 1024 * 1024;
export const PAGE_PAYLOAD_WARN_BYTES = 25 * 1024 * 1024;
export const PAGE_PAYLOAD_REFUSE_BYTES = 50 * 1024 * 1024;
export const TITLE_MAX_LENGTH = 200;
export const DESCRIPTION_MAX_LENGTH = 300;

export const HTML_CACHE_MAX_AGE = 60;
export const ASSET_CACHE_MAX_AGE = 31_536_000;

export const BLOB_RETRY_MAX = 3;
export const BLOB_RETRY_DELAYS_MS = [200, 800, 3200];

export const RESERVED_SLUG_PREFIX = '_';

/**
 * Slugs the publish pipeline refuses outright (EXIT_POLICY) for any mode≠delete,
 * regardless of caller. The daily brief is a PRIVATE artifact (file + event); it
 * must never reach the public web. This pattern is the defense-in-depth backstop
 * so no code path (or stray `robin publish`) can publish one. Matches
 * `daily-brief` and any `daily-brief-<date>` slug; `delete` is exempt (handled
 * before slug validation) so existing briefs stay removable.
 */
export const REFUSED_SLUG_PATTERN = /^daily-brief(?:-|$)/;

export const EXIT_OK = 0;
export const EXIT_CRASH = 1;
export const EXIT_POLICY = 2;
export const EXIT_INPUT = 3;
export const EXIT_UPSTREAM = 4;

/**
 * Default publish taxonomy (display order). Instances can override this list in
 * `user-data/config/publish.yaml` (`categories:`); keep the serving app's
 * category list in sync.
 */
export const CATEGORIES = ['Notes', 'Guides', 'Essays', 'Projects', 'Reference'] as const;

/** Fallback bucket for pages published without a category; rendered last. */
export const UNCATEGORIZED = 'Uncategorized';

export interface PublishConfig {
  categories: readonly string[];
  legacyHosts: readonly string[];
  extraAttachments: ReadonlyMap<string, string>;
}

const DEFAULT_PUBLISH_CONFIG: PublishConfig = {
  categories: CATEGORIES,
  legacyHosts: [],
  extraAttachments: new Map(),
};

const DISALLOWED_ATTACHMENT_EXTS = new Set(['html', 'htm', 'svg', 'js', 'mjs']);
const DISALLOWED_ATTACHMENT_MIME = /html|svg|javascript|xml/i;

function trimmedString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * Read optional per-instance publish settings from `user-data/config/publish.yaml`:
 *   categories: [Notes, Guides, ...]
 *   legacy_hosts: [https://old.example.com]
 *   extra_attachments: { stl: application/octet-stream }
 * Missing file or omitted fields degrade to defaults.
 */
export function readPublishConfig(userDataDir: string): PublishConfig {
  const file = join(userDataDir, 'config', 'publish.yaml');
  if (!existsSync(file)) return DEFAULT_PUBLISH_CONFIG;
  const raw = (parseYaml(readFileSync(file, 'utf8')) ?? {}) as Record<string, unknown>;

  const categories = Array.isArray(raw.categories)
    ? raw.categories.map(trimmedString).filter((s): s is string => s !== null)
    : [];

  const legacyHosts = Array.isArray(raw.legacy_hosts)
    ? raw.legacy_hosts
        .map(trimmedString)
        .filter((s): s is string => s !== null)
        .map((s) => s.replace(/\/+$/, ''))
    : [];

  const extraAttachments = new Map<string, string>();
  if (
    raw.extra_attachments &&
    typeof raw.extra_attachments === 'object' &&
    !Array.isArray(raw.extra_attachments)
  ) {
    for (const [rawExt, rawMime] of Object.entries(
      raw.extra_attachments as Record<string, unknown>,
    )) {
      const ext = rawExt.trim().replace(/^\./, '').toLowerCase();
      const mime = trimmedString(rawMime);
      if (!ext || !/^[a-z0-9]+$/.test(ext) || DISALLOWED_ATTACHMENT_EXTS.has(ext)) continue;
      if (!mime || DISALLOWED_ATTACHMENT_MIME.test(mime)) continue;
      extraAttachments.set(ext, mime);
    }
  }

  return {
    categories: categories.length > 0 ? categories : CATEGORIES,
    legacyHosts,
    extraAttachments,
  };
}

let cachedPublishConfig: PublishConfig | null = null;

function publishConfig(userDataDir?: string): PublishConfig {
  if (userDataDir) {
    try {
      return readPublishConfig(userDataDir);
    } catch (err) {
      if ((err as Error)?.name === 'LabIsolationError') throw err;
      return DEFAULT_PUBLISH_CONFIG;
    }
  }
  if (cachedPublishConfig) return cachedPublishConfig;
  try {
    cachedPublishConfig = readPublishConfig(resolveUserDataDir());
  } catch (err) {
    if ((err as Error)?.name === 'LabIsolationError') throw err;
    return DEFAULT_PUBLISH_CONFIG;
  }
  return cachedPublishConfig;
}

/** Valid publish categories for this instance (`publish.yaml` `categories:` or `CATEGORIES`). */
export function publishCategories(userDataDir?: string): readonly string[] {
  return publishConfig(userDataDir).categories;
}

/** Optional legacy host origins whose `/@<user>/<slug>` links rewrite to `publicUrl`. */
export function publishLegacyHosts(userDataDir?: string): readonly string[] {
  return publishConfig(userDataDir).legacyHosts;
}

/** Optional extra attachment extension → MIME entries from `publish.yaml`. */
export function publishExtraAttachments(userDataDir?: string): ReadonlyMap<string, string> {
  return publishConfig(userDataDir).extraAttachments;
}

/** Tests only. Pass `{}` for defaults without disk I/O, or `null` to clear the cache. */
export function setPublishConfigForTests(cfg: Partial<PublishConfig> | null): void {
  cachedPublishConfig = cfg
    ? {
        categories: cfg.categories ?? CATEGORIES,
        legacyHosts: cfg.legacyHosts ?? [],
        extraAttachments: cfg.extraAttachments ?? new Map(),
      }
    : null;
}

/**
 * Cross-origin hosts a standalone HTML page may load from. Mirrors the page
 * CSP in the publish host's serving app — a host missing there is blocked at
 * serve time, and the publisher only warns. Change both together.
 */
export const PAGE_SCRIPT_HOSTS = [
  'https://cdnjs.cloudflare.com',
  'https://cdn.jsdelivr.net',
  'https://unpkg.com',
] as const;
export const PAGE_STYLE_HOSTS = [
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
  ...PAGE_SCRIPT_HOSTS,
] as const;
/** Max bytes of a local .js/.css file inlined into a page at publish time. */
export const INLINE_ASSET_MAX_BYTES = 2 * 1024 * 1024;
