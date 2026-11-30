# Publish page format

Page metadata and what the publisher does to a page. Commands, URLs, categories,
refusals and secrets: [`docs/PUBLISHING.md`](../../../docs/PUBLISHING.md).

Markdown published via `robin publish --source <file>` supports these frontmatter fields:

| Field | Values | Default | Notes |
|---|---|---|---|
| `title` | string | first H1 / filename | page + OG title |
| `description` | string | none | meta description + dashboard one-liner |
| `category` | one of `publishCategories()` (defaults in `config.ts`, overridden in `publish.yaml`) | `Uncategorized` (+ warning) | unknown value → publish refused |
| `slug` | string | derived from title / filename | treated like `--slug`: overwrites |
| `trust` | `untrusted` / `untrusted-mixed` | none | refused unless `--force-untrusted` |
| `visibility` | `public` | none | legacy no-op; `private` is refused |

Robin should set `category:` on every page it publishes. Forgetting it is non-fatal:
the page lands in `Uncategorized` with a warning, and does again on every republish.

## Standalone HTML pages — the default

New pages are authored as complete `.html` / `.htm` documents — their own
`<head>`, inline `<style>`, layout — and publish as themselves rather than
inside the markdown template (`html-page.ts`). Markdown is the fallback.
Metadata lives in the document:

| Tag | Equivalent frontmatter |
|---|---|
| `<title>` | `title` |
| `<meta name="description" content="…">` | `description` |
| `<meta name="robin:category" content="Guides">` | `category` |
| `<meta name="robin:slug" content="…">` | `slug` |
| `<meta name="robin:trust" content="untrusted">` | `trust` (refused unless `--force-untrusted`) |

`robin:*` metas are directives and are removed from the published page.

What the publisher does to an HTML page (`html-page.ts`) — targeted rewrites,
not an allowlist sanitizer; the security boundary is the serving CSP:
- **JavaScript runs**, sandboxed at serve time: the serving app's
  `PAGE_SECURITY_HEADERS` = `sandbox allow-scripts allow-popups
  allow-popups-to-escape-sandbox allow-downloads` (opaque origin), plus
  `allow-same-origin` for a page whose head starts with the `robin:storage`
  marker (`STORAGE_MARKER` / `storageDecision` in `html-page.ts`, mirrored here
  as `STORAGE_MARKER_SERVE_RE` — keep in sync with the serving app; never on a
  page that handles an `#ak=` key), scripts from 'self' + inline +
  `PAGE_SCRIPT_HOSTS` (cdnjs, jsdelivr, unpkg), no eval, `connect-src https:`.
  The direct blob URL serves HTML as an attachment with `default-src 'none'`, so
  script never runs there. Host lists in `config.ts` mirror that header — change
  both together.
- **Removed:** `<base>`, `<meta http-equiv>` (refresh), `robin:*` directives,
  author robots metas, `<!-- UNTRUSTED-START -->` blocks.
- **Forced:** exactly one `<meta name="robots" content="noindex">`.
- **Added:** the `robin:storage` marker, first in `<head>` (leading comments and
  `<head>` attributes dropped so the host sees it; publish warns if it still
  wouldn't), when the page's scripts or inline `on*` handlers use storage (or `<meta name="robin:storage" content="local">` asks) and none
  touches an unlock key; `content="none"` opts out. Right after the marker, a script
  that strips any `ak=` from the URL fragment before other scripts run.
- A relative `/pages/<slug>` link in a source doc counts as an internal page link and is hashed at publish time.
- **Rewritten:** internal `/pages/<slug>` hrefs (and the legacy `/@<user>/<slug>` form) → `/pages/<slug>-<hash>`; local `<img src>` →
  uploaded (JPEG/PNG/GIF/WebP/AVIF by content sniff, ≤10 MB, no SVG; local
  `srcset`/`<source>` dropped); local attachment hrefs → uploaded
  files (`files.ts`: gpx, csv, zip, pdf, ics, plus `extra_attachments` in
  `user-data/config/publish.yaml`; downloads keep their filename; never html/svg/js); local `<script src>` and `<link
  rel=stylesheet>` → **inlined** (blob-hosted JS/CSS would be CSP-blocked) — only
  `.js`/`.mjs`/`.css` files, and never through a symlink that leaves the source dir.
- **Warned:** off-list script/style hosts, cross-origin iframes, `<form>`
  posts, `<object>`/`<embed>`, and in-script sandbox traps — alert/confirm,
  eval, `document.cookie` on a page without storage, and OSM/CARTO/Stadia map tiles (refused
  without a Referer; use Esri ArcGIS).
- **Refused:** see the discretion gate in `docs/PUBLISHING.md` (both formats).

Recall: `system/brain/cognition/ingest-docs.ts` indexes `.md` and `.html` (not
`.htm`) under `content/knowledge/` and `content/profile/`, HTML as visible text
(`system/lib/html-text.ts`), so HTML pages stay searchable.
