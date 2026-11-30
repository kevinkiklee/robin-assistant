// system/scripts/private-scan-terms.d.mts — types for private-scan-terms.mjs,
// which stays plain JS so the git hooks can run it without a build.
export declare const SCAN_TERMS_VERSION: 1;
export declare const SCAN_TERMS_FIX: string;
export declare function secretsEnvPath(ud: string): string;
export declare function scanTermsCachePath(ud: string): string;
export declare function hostsFromEnvText(text: string): string[];
export declare function readEnvHosts(ud: string): string[];
export declare function readScanTermsCache(ud: string): string[] | null;
export declare function writeScanTermsCache(ud: string): { path: string; hosts: number };
export declare function deploymentHosts(ud: string): string[];
