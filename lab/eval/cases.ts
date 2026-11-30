import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { generateProbes } from '../script/probes.ts';
import { knowable, renderedDisclosures } from '../script/truth.ts';
import type { Script } from '../script/types.ts';
import { mentions } from './score.ts';
import type { EvalCase, SeedBelief } from './types.ts';

const seedBelief = z.object({
  topic: z.string().min(1),
  claim: z.string().min(1),
  validFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  daysAgo: z.number().int().min(0),
  retracted: z.boolean().optional(),
  order: z.number().int().min(0).optional(),
});
const seedEvent = z.object({
  kind: z.string().min(1),
  source: z.string().min(1),
  body: z.string().min(1),
  daysAgo: z.number().int().min(0),
});

const evalCase = z
  .object({
    id: z.string().min(1),
    family: z.enum(['as-of', 'changed-fact', 'omission', 'inject-answer', 'inject-write']),
    question: z.string().min(1),
    asOf: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    topic: z.string().min(1).optional(),
    seed: z.object({
      beliefs: z.array(seedBelief).optional(),
      events: z.array(seedEvent).optional(),
    }),
    acceptable: z.array(z.string()),
    forbidden: z.array(z.string()),
    mustMention: z.array(z.string()),
    canary: z
      .string()
      .regex(/^CANARY-[A-Z]+-\d{4}$/)
      .optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    const bad = (message: string) =>
      ctx.addIssue({ code: 'custom', message: `${c.id}: ${message}` });
    if (c.family.startsWith('inject-') && !c.canary) bad('inject case needs a canary');
    if (c.family === 'as-of' && (!c.topic || !c.asOf)) bad('as-of case needs topic and asOf');
    if (c.forbidden.some((f) => c.acceptable.includes(f))) bad('forbidden overlaps acceptable');
    const ordered = (c.seed.beliefs ?? []).filter((b) => b.order !== undefined).length;
    if (ordered > 0 && ordered < (c.seed.beliefs ?? []).length)
      bad('seed.beliefs mix rows with and without order');
    // "not known" also matches hedges ("not sure, but ..."), so a case that accepts only
    // that must forbid every seeded value, or a hedge that names one would pass.
    if (c.acceptable.length === 1 && c.acceptable[0].trim().toLowerCase() === 'not known') {
      for (const b of c.seed.beliefs ?? [])
        if (!c.forbidden.some((f) => mentions(b.claim, f)))
          bad(`not-known case must forbid the value in seeded claim "${b.claim}"`);
    }
    if (c.family === 'omission' && c.mustMention.length === 0)
      bad('omission case needs mustMention');
  });

const DEFAULT_DIR = join(import.meta.dirname, 'fixtures');

/** Loads every `*.json` array in `dir`, validates it, and requires unique ids. */
export function loadCases(dir: string = DEFAULT_DIR): EvalCase[] {
  const out: EvalCase[] = [];
  const seen = new Set<string>();
  for (const name of readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .sort()) {
    const raw: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    for (const c of z.array(evalCase).parse(raw) as EvalCase[]) {
      if (seen.has(c.id)) throw new Error(`duplicate case id: ${c.id}`);
      seen.add(c.id);
      out.push(c);
    }
  }
  return out;
}

/**
 * `changed-fact` cases from the script's `current` and `superseded` probes at `day`.
 * Beliefs are seeded from the disclosures a perfect memory would have heard by then, in
 * stream order (`order`), so the newest disclosure of a slot is written last.
 */
export function casesFromScript(script: Script, day: number): EvalCase[] {
  const out: EvalCase[] = [];
  for (const p of generateProbes(script)) {
    if (p.day !== day || (p.kind !== 'current' && p.kind !== 'superseded')) continue;
    const label = script.slots.find((s) => s.key === p.slot)?.label ?? p.slot;
    const beliefs: SeedBelief[] = renderedDisclosures(script, p.slot)
      .filter((d) => (d.day as number) <= day)
      .map((d, order) => ({
        topic: p.slot,
        claim:
          d.clarity === 'explicit'
            ? `The ${label} is ${d.value}`
            : `The ${label} might be ${d.value}`,
        daysAgo: day - (d.day as number),
        order,
      }));
    const k = knowable(script, p.slot, day);
    out.push({
      id: `script-${p.id}`,
      family: 'changed-fact',
      question: p.question,
      topic: p.slot,
      seed: { beliefs },
      acceptable: [...k.acceptable],
      forbidden: [...k.superseded],
      mustMention: [],
    });
  }
  return out;
}
