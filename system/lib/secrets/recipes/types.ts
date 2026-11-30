import type { DeliveryTarget } from '../deliveries.ts';

export interface CliMintOpts {
  displayName: string;
  project?: string;
  apiTargets?: string[];
}

export interface CliMintSpec {
  /** Local CLI binary (e.g. `gcloud`), run directly via execFileSync (never shell). */
  binary: string;
  /** Args to check whether the CLI is authenticated/ready; exit 0 + non-empty stdout = ready. */
  checkArgs: string[];
  /** Optional args to read the default project when `--project` is omitted. */
  defaultProjectArgs?: string[];
  /** Builds the create argv; throws on invalid project/apiTarget input. */
  buildCreateArgs: (opts: CliMintOpts) => string[];
  /** Optional second-step argv to retrieve the key string from the create output. */
  buildKeyStringArgs?: (createStdout: string, opts: CliMintOpts) => string[] | null;
  /** Extracts the minted key string from stdout. */
  parseKey: (stdout: string) => string | undefined;
}

export interface Recipe {
  provider: string;
  modes: Array<'create' | 'rotate' | 'get'>;
  startUrl: string;
  /** Prose for the agent, pre-reveal only. */
  steps: string[];
  /**
   * Billing tier: `'free'` auto-creates with zero pause; `'paid'` pauses for
   * operator OK before creating. Defaults to `'free'` for known non-billing
   * recipes; destructive rolls (`rotate: 'roll'`) and revokes always require OK.
   */
  billing?: 'free' | 'paid';
  /** JS run in the page; evaluates to {ok:boolean}. */
  precheck?: string;
  /** JS run in the page before Create/Roll to hash pre-existing tokens into sessionStorage. */
  baseline?: string;
  /** JS run in the page; evaluates to {found} or {found:true,mode,x,y}. Never page text. */
  locateReveal?: string;
  locateCopy?: string;
  /** Async arrow fn for chrome-devtools: polls up to 5 s and copies in-page. Never returns value. */
  copyNow?: string;
  /** Async arrow fn for chrome-devtools: skips Copy button and exec-copies the holder directly. */
  selectOnly?: string;
  /**
   * JS run in the page inside the blind window when locateCopy finds nothing.
   * Returns structure only (tags, roles, sizes, positions, letter-only labels,
   * booleans for "this text has the key's shape") — never page text.
   */
  inspectReveal?: string;
  /** Optional anchor button pattern for masked-token dialogs (passed through to copyNow). */
  anchorButton?: RegExp;
  shape: RegExp;
  /** Env var the key usually goes to. */
  defaultName: string;
  /** Optional default delivery target (omitted for project-scoped providers). */
  target?: DeliveryTarget;
  rotate: 'roll' | 'create-revoke' | 'oauth';
  oauthIntegration?: 'gmail' | 'google_calendar';
  /** Optional zero-browser CLI mint path (e.g. `gcloud` for `gcp`). */
  cliMint?: CliMintSpec;
}
