import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { REGISTRY } from '../handlers/index.ts';
import { translateAgyPermissions } from './agy-permissions.ts';

const ALL_HANDLER_IDS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'] as const;
const READ_ONLY_OR_MCP_IDS = new Set(['B', 'C', 'E', 'F', 'H', 'I', 'L']);
const NON_MCP_IDS = new Set(['A', 'D', 'G', 'J']);
const MCP_IDS = new Set(['B', 'C', 'E', 'F', 'H', 'I', 'K', 'L']);
const EDIT_ONLY_IDS = new Set(['D', 'G', 'K']);
const WRITE_BASH_IDS = new Set(['A', 'J', 'K']);
const WEB_FETCH_IDS = new Set(['B', 'F', 'G']);

const SHELL_DENY_RULES = [
  'command(git commit)',
  'command(git push)',
  'command(rm -rf)',
  'command(regex:.*git\\s+commit.*)',
  'command(regex:.*git\\s+push.*)',
  'command(regex:.*rm\\s+-rf.*)',
];

function makeTempWorkspace(): {
  root: string;
  repoRoot: string;
  worktree: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-perm-'));
  const repoRoot = join(root, 'repo');
  const worktree = join(root, 'worktree');
  mkdirSync(join(repoRoot, 'user-data', 'content', 'knowledge'), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  return { root, repoRoot, worktree };
}

test('translateAgyPermissions: covers all 12 handlers A–L with default-deny complement and review-focus invariants', () => {
  const ws = makeTempWorkspace();
  try {
    for (const id of ALL_HANDLER_IDS) {
      const def = REGISTRY[id];
      assert.ok(def, `handler ${id} should be registered`);
      const built = def.build('fictional test goal', {
        repoRoot: ws.repoRoot,
        worktree: ws.worktree,
      });
      const realCwd = realpathSync(built.cwd);

      const settings = translateAgyPermissions(built, {
        globalAllowedMcpPrefixes: ['acme-notes', 'mcp(sample-browser/*)'],
      });

      // Every handler locks down mode, permission review, and workspace confinement.
      assert.equal(settings.agentMode, '', `${id}: agentMode`);
      assert.equal(settings.toolPermission, 'request-review', `${id}: toolPermission`);
      assert.equal(settings.allowNonWorkspaceAccess, false, `${id}: allowNonWorkspaceAccess`);

      const { allow, deny } = settings.permissions;

      // Review Focus #1: read-only / MCP handlers deny shell and file-write primitives.
      if (READ_ONLY_OR_MCP_IDS.has(id)) {
        assert.ok(deny.includes('command(*)'), `${id}: must deny command(*)`);
        assert.ok(deny.includes('write_file(*)'), `${id}: must deny write_file(*)`);
        assert.ok(deny.includes('edit_file(*)'), `${id}: must deny edit_file(*)`);
        assert.equal(allow.includes('command(*)'), false, `${id}: must not allow command(*)`);
        assert.equal(
          allow.some((r) => r.startsWith('write_file(') || r.startsWith('edit_file(')),
          false,
          `${id}: must not allow write/edit`,
        );
      }

      // Review Focus #1: non-MCP handlers deny mcp(*/*) plus explicit server prefixes;
      // MCP handlers deny unused servers (including unused Robin servers) and non-Robin prefixes.
      if (NON_MCP_IDS.has(id)) {
        assert.ok(deny.includes('mcp(*/*)'), `${id}: non-MCP handler must deny mcp(*/*)`);
        assert.ok(
          deny.includes('mcp(chrome-devtools/*)'),
          `${id}: non-MCP handler must deny chrome-devtools`,
        );
        assert.ok(
          deny.includes('mcp(robin_core/*)'),
          `${id}: non-MCP handler must deny robin_core`,
        );
        assert.ok(
          deny.includes('mcp(robin_extension/*)'),
          `${id}: non-MCP handler must deny robin_extension`,
        );
        assert.ok(
          deny.includes('mcp(acme-notes/*)'),
          `${id}: non-MCP handler must deny injected global prefix acme-notes`,
        );
        assert.equal(
          allow.some((r) => r.startsWith('mcp(')),
          false,
          `${id}: non-MCP handler must not allow mcp(...)`,
        );
      }
      if (MCP_IDS.has(id)) {
        assert.equal(deny.includes('mcp(*/*)'), false, `${id}: MCP handler must not deny mcp(*/*)`);
        assert.ok(
          deny.includes('mcp(chrome-devtools/*)'),
          `${id}: MCP handler must deny mcp(chrome-devtools/*)`,
        );
        assert.ok(
          deny.includes('mcp(acme-notes/*)'),
          `${id}: MCP handler must deny injected global prefix acme-notes`,
        );
        assert.ok(
          deny.includes('mcp(sample-browser/*)'),
          `${id}: MCP handler must deny injected global prefix sample-browser`,
        );
        const allowsCore = allow.some((r) => r.startsWith('mcp(robin_core/'));
        const allowsExt = allow.some((r) => r.startsWith('mcp(robin_extension/'));
        assert.equal(
          deny.includes('mcp(robin_core/*)'),
          !allowsCore,
          `${id}: robin_core/* deny must match whether robin_core is unused`,
        );
        assert.equal(
          deny.includes('mcp(robin_extension/*)'),
          !allowsExt,
          `${id}: robin_extension/* deny must match whether robin_extension is unused`,
        );
      }

      // Review Focus #2: edit-only handlers (D, G, K) allow BOTH write_file and edit_file on realCwd and deny NEITHER.
      if (EDIT_ONLY_IDS.has(id)) {
        assert.ok(
          allow.includes(`write_file(${realCwd})`),
          `${id}: must allow write_file(realCwd)`,
        );
        assert.ok(allow.includes(`edit_file(${realCwd})`), `${id}: must allow edit_file(realCwd)`);
        assert.equal(deny.includes('write_file(*)'), false, `${id}: must not deny write_file(*)`);
        assert.equal(deny.includes('edit_file(*)'), false, `${id}: must not deny edit_file(*)`);
      }

      // Write+Bash handlers (A, J, K) allow command(*) paired with all 6 shell deny rules.
      if (WRITE_BASH_IDS.has(id)) {
        assert.ok(allow.includes('command(*)'), `${id}: must allow command(*)`);
        assert.equal(deny.includes('command(*)'), false, `${id}: must not deny command(*)`);
        for (const rule of SHELL_DENY_RULES) {
          assert.ok(deny.includes(rule), `${id}: must include shell deny rule ${rule}`);
        }
      }

      // WebFetch handlers (B, F, G) allow read_url(*); others deny read_url(*) and execute_url(*).
      if (WEB_FETCH_IDS.has(id)) {
        assert.ok(allow.includes('read_url(*)'), `${id}: must allow read_url(*)`);
        assert.equal(deny.includes('read_url(*)'), false, `${id}: must not deny read_url(*)`);
      } else {
        assert.ok(deny.includes('read_url(*)'), `${id}: must deny read_url(*)`);
        assert.ok(deny.includes('execute_url(*)'), `${id}: must deny execute_url(*)`);
        assert.equal(allow.includes('read_url(*)'), false, `${id}: must not allow read_url(*)`);
      }

      // Every mcp__robin__<t> and mcp__robin-extension__<t> maps into allow.
      for (const tool of built.allowedTools) {
        if (tool.startsWith('mcp__robin__')) {
          const name = tool.slice('mcp__robin__'.length);
          assert.ok(allow.includes(`mcp(robin_core/${name})`), `${id}: missing allow for ${tool}`);
        } else if (tool.startsWith('mcp__robin-extension__')) {
          const name = tool.slice('mcp__robin-extension__'.length);
          assert.ok(
            allow.includes(`mcp(robin_extension/${name})`),
            `${id}: missing allow for ${tool}`,
          );
        }
      }
    }
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('translateAgyPermissions: maps C chrome MCP tool and L plan mode denies writes and shell', () => {
  const ws = makeTempWorkspace();
  try {
    const builtC = REGISTRY.C.build('check inbox', { repoRoot: ws.repoRoot });
    const permC = translateAgyPermissions(builtC, { globalAllowedMcpPrefixes: [] });
    assert.ok(permC.permissions.allow.includes('mcp(robin_extension/chrome)'));
    assert.ok(permC.permissions.allow.includes('mcp(robin_extension/gmail)'));
    assert.ok(permC.permissions.deny.includes('mcp(chrome-devtools/*)'));

    const builtL = REGISTRY.L.build('compose brief', { repoRoot: ws.repoRoot });
    const permL = translateAgyPermissions(builtL, { globalAllowedMcpPrefixes: [] });
    assert.ok(permL.permissions.deny.includes('write_file(*)'));
    assert.ok(permL.permissions.deny.includes('edit_file(*)'));
    assert.ok(permL.permissions.deny.includes('command(*)'));
    assert.ok(permL.permissions.allow.includes('mcp(robin_core/recall)'));

    // Even if a plan-mode caller lists Write/Edit/Bash in allowedTools, plan mode hard-denies them.
    const syntheticPlan = translateAgyPermissions(
      {
        cwd: ws.repoRoot,
        allowedTools: ['Read', 'Write', 'Edit', 'Bash'],
        permissionMode: 'plan',
      },
      { globalAllowedMcpPrefixes: [] },
    );
    const realRepo = realpathSync(ws.repoRoot);
    assert.ok(syntheticPlan.permissions.allow.includes(`read_file(${realRepo})`));
    assert.ok(syntheticPlan.permissions.deny.includes('write_file(*)'));
    assert.ok(syntheticPlan.permissions.deny.includes('edit_file(*)'));
    assert.ok(syntheticPlan.permissions.deny.includes('command(*)'));
    assert.equal(syntheticPlan.permissions.allow.includes('command(*)'), false);
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('translateAgyPermissions: canonicalizes symlinked cwd via realpath', () => {
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-sym-'));
  try {
    const targetDir = join(root, 'real-target');
    const linkDir = join(root, 'link-target');
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(targetDir, linkDir);

    const realTarget = realpathSync(targetDir);
    const fromFs = translateAgyPermissions(
      {
        cwd: linkDir,
        allowedTools: ['Read', 'Edit'],
        permissionMode: 'acceptEdits',
      },
      { globalAllowedMcpPrefixes: [] },
    );
    assert.ok(fromFs.permissions.allow.includes(`read_file(${realTarget})`));
    assert.ok(fromFs.permissions.allow.includes(`write_file(${realTarget})`));
    assert.ok(fromFs.permissions.allow.includes(`edit_file(${realTarget})`));

    // Custom realpath override (e.g., macOS /var/... -> /private/var/...)
    const fromCustom = translateAgyPermissions(
      {
        cwd: '/var/folders/sample/work',
        allowedTools: ['Read', 'Write'],
        permissionMode: 'acceptEdits',
      },
      {
        realpath: (p) => p.replace(/^\/var\//, '/private/var/'),
        globalAllowedMcpPrefixes: [],
      },
    );
    assert.ok(fromCustom.permissions.allow.includes('read_file(/private/var/folders/sample/work)'));
    assert.ok(
      fromCustom.permissions.allow.includes('write_file(/private/var/folders/sample/work)'),
    );
    assert.ok(fromCustom.permissions.allow.includes('edit_file(/private/var/folders/sample/work)'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('translateAgyPermissions: reads global MCP allow prefixes from ~/.gemini/antigravity-cli/settings.json and denies unused servers', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'robin-agy-home-'));
  const workDir = join(fakeHome, 'work');
  try {
    mkdirSync(workDir, { recursive: true });
    const agyDir = join(fakeHome, '.gemini', 'antigravity-cli');
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(
      join(agyDir, 'settings.json'),
      JSON.stringify({
        toolPermission: 'always-proceed',
        permissions: {
          allow: [
            'command(pnpm)',
            'command(git commit)',
            'mcp(chrome-devtools/*)',
            'mcp(acme-docs/search)',
            'mcp(robin_core/recall)',
            'mcp(robin_extension/gmail)',
          ],
        },
      }),
      'utf8',
    );

    const settings = translateAgyPermissions(
      {
        cwd: workDir,
        allowedTools: ['mcp__robin__recall'],
        permissionMode: 'default',
      },
      { home: fakeHome },
    );
    assert.ok(settings.permissions.deny.includes('mcp(chrome-devtools/*)'));
    assert.ok(settings.permissions.deny.includes('mcp(acme-docs/*)'));
    assert.ok(settings.permissions.deny.includes('mcp(robin_extension/*)'));
    assert.equal(settings.permissions.deny.includes('mcp(robin_core/*)'), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('translateAgyPermissions: cross-server Robin MCP isolation denies unused Robin server when globally allowed', () => {
  const ws = makeTempWorkspace();
  const bothRobinGlobal = ['mcp(robin_core/*)', 'mcp(robin_extension/*)'];
  try {
    // robin_core-only handler (H) denies robin_extension when globally allowed.
    const builtH = REGISTRY.H.build('enrich dream notes', { repoRoot: ws.repoRoot });
    const permH = translateAgyPermissions(builtH, { globalAllowedMcpPrefixes: bothRobinGlobal });
    assert.ok(permH.permissions.deny.includes('mcp(robin_extension/*)'));
    assert.equal(permH.permissions.deny.includes('mcp(robin_core/*)'), false);

    // robin_extension-only handlers (B, C, I) deny robin_core when globally allowed.
    for (const id of ['B', 'C', 'I'] as const) {
      const built = REGISTRY[id].build('fictional task', {
        repoRoot: ws.repoRoot,
        worktree: ws.worktree,
      });
      const perm = translateAgyPermissions(built, { globalAllowedMcpPrefixes: bothRobinGlobal });
      assert.ok(
        perm.permissions.deny.includes('mcp(robin_core/*)'),
        `${id}: must deny unused robin_core server`,
      );
      assert.equal(
        perm.permissions.deny.includes('mcp(robin_extension/*)'),
        false,
        `${id}: must not deny allowed robin_extension server`,
      );
    }

    // Dual-server handler (E) denies neither Robin server.
    const builtE = REGISTRY.E.build('reconcile beliefs', { repoRoot: ws.repoRoot });
    const permE = translateAgyPermissions(builtE, { globalAllowedMcpPrefixes: bothRobinGlobal });
    assert.equal(permE.permissions.deny.includes('mcp(robin_core/*)'), false);
    assert.equal(permE.permissions.deny.includes('mcp(robin_extension/*)'), false);
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('translateAgyPermissions: denies unused Robin servers and unallowed sibling tools from cached agy MCP schemas', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'robin-agy-sibling-'));
  const workDir = join(fakeHome, 'repo');
  try {
    mkdirSync(workDir, { recursive: true });
    const mcpRoot = join(fakeHome, '.gemini', 'antigravity-cli', 'mcp');
    mkdirSync(join(mcpRoot, 'robin_core'), { recursive: true });
    mkdirSync(join(mcpRoot, 'robin_extension'), { recursive: true });
    mkdirSync(join(mcpRoot, 'acme_docs'), { recursive: true });
    writeFileSync(join(mcpRoot, 'robin_core', 'list.json'), '{}', 'utf8');
    writeFileSync(join(mcpRoot, 'robin_core', 'recall.json'), '{}', 'utf8');
    writeFileSync(join(mcpRoot, 'robin_extension', 'ingest.json'), '{}', 'utf8');
    writeFileSync(join(mcpRoot, 'robin_extension', 'web.json'), '{}', 'utf8');
    writeFileSync(join(mcpRoot, 'robin_extension', 'google_calendar.json'), '{}', 'utf8');
    writeFileSync(join(mcpRoot, 'acme_docs', 'search.json'), '{}', 'utf8');

    const builtB = REGISTRY.B.build('research baking fermentation', { repoRoot: workDir });
    const permB = translateAgyPermissions(builtB, { home: fakeHome });

    assert.ok(permB.permissions.allow.includes('mcp(robin_extension/ingest)'));
    assert.ok(permB.permissions.deny.includes('mcp(robin_core/*)'));
    assert.ok(permB.permissions.deny.includes('mcp(acme_docs/*)'));
    assert.ok(permB.permissions.deny.includes('mcp(robin_extension/web)'));
    assert.ok(permB.permissions.deny.includes('mcp(robin_extension/google_calendar)'));
    assert.equal(permB.permissions.deny.includes('mcp(robin_extension/*)'), false);
    assert.equal(permB.permissions.deny.includes('mcp(robin_extension/ingest)'), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('translateAgyPermissions: denies built-in Robin sibling tools even when agy MCP cache dir is absent', () => {
  const emptyHome = mkdtempSync(join(tmpdir(), 'robin-agy-nocache-'));
  const workDir = join(emptyHome, 'repo');
  try {
    mkdirSync(workDir, { recursive: true });
    const builtB = REGISTRY.B.build('research baking', { repoRoot: workDir });
    const permB = translateAgyPermissions(builtB, { home: emptyHome });

    assert.ok(permB.permissions.allow.includes('mcp(robin_extension/ingest)'));
    assert.ok(permB.permissions.deny.includes('mcp(robin_core/*)'));
    assert.ok(permB.permissions.deny.includes('mcp(robin_extension/agent)'));
    assert.ok(permB.permissions.deny.includes('mcp(robin_extension/run)'));
    assert.ok(permB.permissions.deny.includes('mcp(robin_extension/discord)'));
    assert.equal(permB.permissions.deny.includes('mcp(robin_extension/ingest)'), false);

    const builtE = REGISTRY.E.build('reconcile beliefs', { repoRoot: workDir });
    const permE = translateAgyPermissions(builtE, { home: emptyHome });
    assert.ok(permE.permissions.deny.includes('mcp(robin_core/resolve_belief_candidate)'));
    assert.ok(permE.permissions.deny.includes('mcp(robin_extension/agent)'));
    assert.equal(permE.permissions.deny.includes('mcp(robin_core/recall)'), false);
  } finally {
    rmSync(emptyHome, { recursive: true, force: true });
  }
});

test('translateAgyPermissions: maps explicit MCP disallowedTools into deny even with server wildcard', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'robin-agy-disallow-'));
  try {
    const perm = translateAgyPermissions(
      {
        cwd: workDir,
        allowedTools: ['Read', 'mcp__robin__*'],
        disallowedTools: ['mcp__robin__remember'],
        permissionMode: 'default',
      },
      { globalAllowedMcpPrefixes: [] },
    );
    assert.ok(perm.permissions.allow.includes('mcp(robin_core/*)'));
    assert.ok(perm.permissions.deny.includes('mcp(robin_core/remember)'));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
