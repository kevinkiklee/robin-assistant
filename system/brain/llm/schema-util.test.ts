import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { parseStructuredOutput, zodToCleanJsonSchema } from './schema-util.ts';

function containsKey(obj: unknown, key: string): boolean {
  if (Array.isArray(obj)) return obj.some((item) => containsKey(item, key));
  if (obj !== null && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (k === key || containsKey(v, key)) return true;
    }
  }
  return false;
}

test('zodToCleanJsonSchema strips top-level and nested $schema keys', () => {
  const s = z.object({
    ok: z.boolean(),
    note: z.string().optional(),
    nested: z.object({ count: z.number().int() }).optional(),
  });
  const js = zodToCleanJsonSchema(s);
  assert.equal('$schema' in js, false);
  assert.equal(containsKey(js, '$schema'), false);
  assert.equal(js.type, 'object');
});

test('parseStructuredOutput strips markdown json fences and validates with Zod', () => {
  const s = z.object({ n: z.number() });
  assert.deepEqual(parseStructuredOutput(s, '```json\n{"n": 42}\n```'), { n: 42 });
  assert.deepEqual(parseStructuredOutput(s, '```\n{"n": 13}\n```'), { n: 13 });
  assert.deepEqual(parseStructuredOutput(s, '{"n": 99}'), { n: 99 });
  assert.deepEqual(parseStructuredOutput(s, { n: 7 }), { n: 7 });
});

test('parseStructuredOutput throws descriptive error on bad JSON or schema mismatch', () => {
  const s = z.object({ n: z.number() });
  assert.throws(() => parseStructuredOutput(s, '{not json'), /structured output validation failed/);
  assert.throws(
    () => parseStructuredOutput(s, '{"n": "wrong"}'),
    /structured output validation failed/,
  );
  assert.throws(
    () => parseStructuredOutput(s, { n: 'wrong' }),
    /structured output validation failed/,
  );
});
