// No imports: the registry (which the dashboard loads) and the build worker both read this.

/** The waits before a build reads a workflow or ref file from GitHub again after a failed read, one per failure in turn; the failure after the last ends the build. */
export const REPO_FILE_RETRY_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000, 60_000];
