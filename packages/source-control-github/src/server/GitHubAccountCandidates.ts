import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Effect from "effect/Effect";

import { GH_PROCESS_CONCURRENCY } from "./GitHubCredentials.ts";
import { parseGitHubAuthStatus } from "./gitHubAuthStatus.ts";

/**
 * The `gh` logins on `host` that can be chosen for a repository: signed in, and not a token
 * variable, which `gh auth token --user` cannot be asked for.
 */
export const readGitHubAccountCandidates = (
  process: SourceControlHost.SourceControlHost["Service"]["process"],
  cwd: string,
  host: string,
) =>
  process
    .run({
      operation: "ProjectGitHubAccount.candidates",
      command: "gh",
      args: ["auth", "status", "--json", "hosts"],
      cwd,
      env: { GH_PROMPT_DISABLED: "1" },
      allowNonZeroExit: true,
      timeoutMs: 10_000,
      concurrency: GH_PROCESS_CONCURRENCY,
    })
    .pipe(
      Effect.map((output) =>
        parseGitHubAuthStatus(output.stdout)
          .accounts.filter(
            (account) =>
              account.authenticated &&
              account.environmentVariable === null &&
              account.host === host,
          )
          .map(({ account, active }) => ({ account, active })),
      ),
      // Without gh there is no account to pick, which reads the same as one login.
      Effect.orElseSucceed(() => []),
    );
