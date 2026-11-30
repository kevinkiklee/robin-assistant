import { standardLocators } from './generic.ts';
import type { CliMintOpts, Recipe } from './types.ts';

const shape = /^AIza[0-9A-Za-z_-]{35}$/;
const PROJECT_RE = /^[a-z][a-z0-9-]{4,29}$/;
const API_TARGET_RE = /^[a-z0-9.-]+$/;

function validateProject(project: string | undefined): string | undefined {
  if (project === undefined) return undefined;
  if (!PROJECT_RE.test(project)) {
    throw new Error(`invalid GCP project ID: ${project}`);
  }
  return project;
}

function validateApiTargets(targets: string[] | undefined): string[] {
  const out: string[] = [];
  for (const t of targets ?? []) {
    if (!API_TARGET_RE.test(t)) throw new Error(`invalid GCP api target: ${t}`);
    out.push(t);
  }
  return out;
}

export const gcp: Recipe = {
  provider: 'gcp',
  modes: ['create', 'get'],
  billing: 'paid',
  startUrl: 'https://console.cloud.google.com/apis/credentials',
  steps: [
    'Prefer `robin secret mint gcp <NAME>` when `gcloud` is installed and authenticated (its 1-click macOS dialog is the single OK — do not double-prompt in chat).',
    'Browser fallback: open the start URL and confirm the target GCP project. If it shows Google sign-in, stop and ask the operator to sign in.',
    'Paid/usage-billed API key: pause for operator OK naming the GCP project and API restrictions before creating. (No pause for `--get` re-reads.)',
    'After OK: pre-arm prep → `robin secret arm --tab <id>` → click Create credentials → API key → capture → `robin secret set <NAME> --from-clipboard` → close the tab.',
  ],
  shape,
  defaultName: 'GOOGLE_PLACES_API_KEY',
  rotate: 'create-revoke',
  cliMint: {
    binary: 'gcloud',
    checkArgs: ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'],
    defaultProjectArgs: ['config', 'get-value', 'project'],
    buildCreateArgs: (opts: CliMintOpts): string[] => {
      const args = [
        'services',
        'api-keys',
        'create',
        `--display-name=${opts.displayName}`,
        '--format=json',
      ];
      const project = validateProject(opts.project);
      if (project) args.push(`--project=${project}`);
      for (const svc of validateApiTargets(opts.apiTargets)) {
        args.push(`--api-target=service=${svc}`);
      }
      return args;
    },
    buildKeyStringArgs: (createStdout: string, opts: CliMintOpts): string[] | null => {
      try {
        const parsed = JSON.parse(createStdout) as {
          response?: { name?: string; keyString?: string };
          name?: string;
          keyString?: string;
        };
        if (parsed.keyString || parsed.response?.keyString) return null;
        const name = parsed.response?.name ?? parsed.name;
        if (typeof name !== 'string' || !name.trim()) return null;
        const args = ['services', 'api-keys', 'get-key-string', name.trim(), '--format=json'];
        const project = validateProject(opts.project);
        if (project) args.push(`--project=${project}`);
        return args;
      } catch {
        return null;
      }
    },
    parseKey: (stdout: string): string | undefined => {
      try {
        const parsed = JSON.parse(stdout) as {
          keyString?: string;
          response?: { keyString?: string };
        };
        const v = parsed.keyString ?? parsed.response?.keyString;
        return typeof v === 'string' && v.trim() ? v.trim() : undefined;
      } catch {
        const m = stdout.match(/AIza[0-9A-Za-z_-]{35}/);
        return m?.[0];
      }
    },
  },
  ...standardLocators(shape),
};
