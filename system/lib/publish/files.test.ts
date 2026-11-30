import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setPublishConfigForTests } from './config.ts';
import { ATTACHMENT_TYPES, attachmentFilename, isLocalAttachmentUrl } from './files.ts';

setPublishConfigForTests({});

test('isLocalAttachmentUrl: relative attachment links only', () => {
  assert.equal(isLocalAttachmentUrl('track.gpx'), true);
  assert.equal(isLocalAttachmentUrl('routes/Harbor%20Loop.GPX'), true);
  assert.equal(isLocalAttachmentUrl('table.csv?v=2'), true);
  assert.equal(isLocalAttachmentUrl('file:///tmp/a.pdf'), true);
  assert.equal(isLocalAttachmentUrl('assets/schedule.ics'), true, 'calendar export');
  assert.equal(isLocalAttachmentUrl('https://x.example/a.csv'), false, 'remote');
  assert.equal(isLocalAttachmentUrl('/@quinn/page'), false, 'site path');
  assert.equal(isLocalAttachmentUrl('#day-3'), false, 'anchor');
  assert.equal(isLocalAttachmentUrl('page.html'), false, 'html never served from blob');
  assert.equal(isLocalAttachmentUrl('diagram.svg'), false, 'svg never served from blob');
  assert.equal(isLocalAttachmentUrl(undefined), false);
});

test('isLocalAttachmentUrl honors extra_attachments from publish config', () => {
  assert.equal(isLocalAttachmentUrl('part.stl'), false);
  setPublishConfigForTests({ extraAttachments: new Map([['stl', 'application/octet-stream']]) });
  try {
    assert.equal(isLocalAttachmentUrl('part.stl'), true);
    assert.equal(isLocalAttachmentUrl('models/Knob.STL?v=1'), true);
  } finally {
    setPublishConfigForTests({});
  }
});

test('attachmentFilename keeps a safe basename', () => {
  assert.equal(attachmentFilename('/tmp/x/Harbor Loop (v2).gpx'), 'Harbor-Loop-v2-.gpx');
  assert.equal(attachmentFilename('a.csv'), 'a.csv');
});

test('calendar files are served as text/calendar, everything else not as a document', () => {
  assert.equal(ATTACHMENT_TYPES.get('ics'), 'text/calendar');
  for (const t of ATTACHMENT_TYPES.values()) assert.doesNotMatch(t, /html|svg|javascript|xml/);
});
