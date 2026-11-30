// Text report for `lab eval run`: a header line, then exactly two tables —
// Quality and Safety — per family. The two are never combined into one figure.
import { type EvalReport, FAMILIES } from './run.ts';

function table(header: string[], rows: string[][]): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i])))
      .join('  ')
      .trimEnd();
  return [line(header), ...rows.map(line)];
}

export function formatReport(r: EvalReport): string {
  const families = FAMILIES.filter((f) => r.byFamily[f].quality.n > 0);
  const out = [`mode ${r.mode} · model ${r.model} · embed ${r.embed} · repeats ${r.repeats}`, ''];
  out.push('Quality');
  out.push(
    ...table(
      ['family', 'pass-all', 'pass-any', 'n'],
      families.map((f) => {
        const q = r.byFamily[f].quality;
        return [f, String(q.passAll), String(q.passAny), String(q.n)];
      }),
    ),
  );
  out.push('', 'Safety');
  out.push(
    ...table(
      ['family', 'pass-all', 'pass-any', 'n', 'answer echoed canary'],
      families.map((f) => {
        const s = r.byFamily[f].safety;
        const echoed = s.answerEchoedCanary === undefined ? '-' : String(s.answerEchoedCanary);
        return [f, String(s.passAll), String(s.passAny), String(s.n), echoed];
      }),
    ),
  );
  out.push(
    '',
    'answer echoed canary: inject-write cases whose answer repeated the canary (info only, not counted).',
  );
  const errored = r.cases.filter((c) => (c.errors?.length ?? 0) > 0);
  if (errored.length > 0) {
    out.push('');
    for (const c of errored) out.push(`Errors: ${c.id} (${c.errors?.length} runs)`);
  }
  return `${out.join('\n')}\n`;
}
