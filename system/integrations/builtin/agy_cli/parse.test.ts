import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { TRANSCRIPT_MAX_BYTES } from '../../../brain/cognition/capture.ts';
import {
  agyBrainRoot,
  agyTranscriptFileToCapture,
  checkAgyTranscriptPath,
  extractUserRequest,
} from './parse.ts';

describe('agy_cli transcript parser', () => {
  let tmpRoot: string;
  let brainRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'robin-agy-parse-'));
    brainRoot = agyBrainRoot(tmpRoot);
    mkdirSync(brainRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('extracts USER_INPUT (USER_EXPLICIT) and visible prose PLANNER_RESPONSE (MODEL), skipping tool-only and GENERIC entries', () => {
    const convDir = join(brainRoot, 'conv-1');
    mkdirSync(convDir, { recursive: true });
    const transcriptPath = join(convDir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: 'system prompt text',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content:
          '<USER_REQUEST>Where should I put the coffee grinder?</USER_REQUEST><ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'read_file' }],
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        content: 'raw tool output that must be ignored',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: '   ',
      }),
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: 'On the counter next to the espresso machine.',
      }),
    ];
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`);

    const capture = agyTranscriptFileToCapture('conv-1', transcriptPath, '/tmp/workspace');
    assert.equal(capture.sessionId, 'agy:conv-1');
    assert.equal(capture.cwd, '/tmp/workspace');
    assert.deepEqual(capture.turns, [
      { role: 'user', content: 'Where should I put the coffee grinder?' },
      { role: 'assistant', content: 'On the counter next to the espresso machine.' },
    ]);
  });

  it('extractUserRequest strips <ADDITIONAL_METADATA>, <SKILL>, and <USER_SETTINGS_CHANGE>', () => {
    const raw =
      '<USER_REQUEST>hello</USER_REQUEST><ADDITIONAL_METADATA>lots of context<SKILL>huge</SKILL></ADDITIONAL_METADATA><USER_SETTINGS_CHANGE>theme=dark</USER_SETTINGS_CHANGE>';
    assert.equal(extractUserRequest(raw), 'hello');

    const multiline =
      '<USER_REQUEST>\nline one\nline two\n</USER_REQUEST><ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>';
    assert.equal(extractUserRequest(multiline), 'line one\nline two');

    assert.equal(extractUserRequest('plain prompt without tags'), 'plain prompt without tags');
    assert.equal(extractUserRequest('<USER_REQUEST>truncated mid-prompt'), 'truncated mid-prompt');
    assert.equal(
      extractUserRequest(
        '<USER_REQUEST>   </USER_REQUEST><ADDITIONAL_METADATA>secret</ADDITIONAL_METADATA>',
      ),
      '',
    );
  });

  it('loads matching step_index from sibling transcript_full.jsonl when truncated_fields includes content', () => {
    const convDir = join(brainRoot, 'conv-full');
    mkdirSync(convDir, { recursive: true });
    const transcriptPath = join(convDir, 'transcript.jsonl');
    const fullPath = join(convDir, 'transcript_full.jsonl');

    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>truncated...',
          truncated_fields: ['content'],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'Sure, here is the full explanation.',
        }),
      ].join('\n'),
    );

    writeFileSync(
      fullPath,
      [
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content:
            '<USER_REQUEST>Please explain dark roast extraction ratios.</USER_REQUEST><ADDITIONAL_METADATA><SKILL>huge skill block</SKILL></ADDITIONAL_METADATA>',
        }),
      ].join('\n'),
    );

    const capture = agyTranscriptFileToCapture('conv-full', transcriptPath);
    assert.deepEqual(capture.turns, [
      { role: 'user', content: 'Please explain dark roast extraction ratios.' },
      { role: 'assistant', content: 'Sure, here is the full explanation.' },
    ]);
  });

  it('falls back cleanly to transcript.jsonl when transcript_full.jsonl is absent or exceeds TRANSCRIPT_MAX_BYTES', () => {
    const convMissing = join(brainRoot, 'conv-no-full');
    mkdirSync(convMissing, { recursive: true });
    const missingFullTranscript = join(convMissing, 'transcript.jsonl');
    writeFileSync(
      missingFullTranscript,
      [
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>short prompt</USER_REQUEST><ADDITIONAL_METADATA>cut',
          truncated_fields: ['content'],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'Fallback response.',
        }),
      ].join('\n'),
    );
    const cap1 = agyTranscriptFileToCapture('conv-no-full', missingFullTranscript);
    assert.deepEqual(cap1.turns, [
      { role: 'user', content: 'short prompt' },
      { role: 'assistant', content: 'Fallback response.' },
    ]);

    const convOversized = join(brainRoot, 'conv-big-full');
    mkdirSync(convOversized, { recursive: true });
    const bigFullTranscript = join(convOversized, 'transcript.jsonl');
    const bigFullPath = join(convOversized, 'transcript_full.jsonl');
    writeFileSync(
      bigFullTranscript,
      [
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>safe fallback</USER_REQUEST>',
          truncated_fields: ['content'],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'Handled safely.',
        }),
      ].join('\n'),
    );
    writeFileSync(bigFullPath, '');
    truncateSync(bigFullPath, TRANSCRIPT_MAX_BYTES + 1);

    const cap2 = agyTranscriptFileToCapture('conv-big-full', bigFullTranscript);
    assert.deepEqual(cap2.turns, [
      { role: 'user', content: 'safe fallback' },
      { role: 'assistant', content: 'Handled safely.' },
    ]);
  });

  it('ignores sibling transcript_full.jsonl when it is a symlink pointing outside the directory', () => {
    const convDir = join(brainRoot, 'conv-symlink-full');
    mkdirSync(convDir, { recursive: true });
    const transcriptPath = join(convDir, 'transcript.jsonl');
    const outsideFullPath = join(tmpRoot, 'outside-full.jsonl');

    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>compact prompt</USER_REQUEST>',
          truncated_fields: ['content'],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'Compact assistant reply.',
        }),
      ].join('\n'),
    );

    writeFileSync(
      outsideFullPath,
      JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>EXTERNAL SECRET MUST NOT BE READ</USER_REQUEST>',
      }),
    );

    symlinkSync(outsideFullPath, join(convDir, 'transcript_full.jsonl'));

    const capture = agyTranscriptFileToCapture('conv-symlink-full', transcriptPath);
    assert.deepEqual(capture.turns, [
      { role: 'user', content: 'compact prompt' },
      { role: 'assistant', content: 'Compact assistant reply.' },
    ]);
  });

  it('returns empty turns on missing transcript.jsonl (ENOENT)', () => {
    const missing = join(brainRoot, 'missing-conv', 'transcript.jsonl');
    const capture = agyTranscriptFileToCapture('missing-conv', missing, '/tmp/cwd');
    assert.deepEqual(capture, {
      sessionId: 'agy:missing-conv',
      turns: [],
      cwd: '/tmp/cwd',
    });
  });

  it('checkAgyTranscriptPath allows files inside brain/ and rejects out-of-root paths and escaping symlinks', () => {
    const convDir = join(brainRoot, 'conv-ok');
    mkdirSync(convDir, { recursive: true });
    const okFile = join(convDir, 'transcript.jsonl');
    writeFileSync(okFile, '');

    const okRes = checkAgyTranscriptPath(okFile, tmpRoot);
    assert.equal(okRes.ok, true);

    const outsideFile = join(tmpRoot, 'outside.jsonl');
    writeFileSync(outsideFile, '');
    const outRes = checkAgyTranscriptPath(outsideFile, tmpRoot);
    assert.equal(outRes.ok, false);

    const symlinkPath = join(convDir, 'escape.jsonl');
    symlinkSync(outsideFile, symlinkPath);
    const symRes = checkAgyTranscriptPath(symlinkPath, tmpRoot);
    assert.equal(symRes.ok, false);
  });
});
