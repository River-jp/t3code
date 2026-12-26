import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../state/query";
import { sourceControlEnvironment } from "../state/sourceControl";
import { useAtomCommand } from "../state/use-atom-command";
import { RedactedLogin } from "./settings/SourceControlAccountSettings";
import { Button } from "./ui/button";
import { toastManager } from "./ui/toast";

/** The server's refusal to publish over a project's own GitHub account. */
export function isProjectAccountConflictError(
  error: unknown,
): error is { readonly reason: "project-account-conflict"; readonly detail: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    "reason" in error &&
    error.reason === "project-account-conflict" &&
    "detail" in error &&
    typeof error.detail === "string"
  );
}

/**
 * Publishing creates the repository as the host-level account, which a project reading GitHub as
 * another account cannot reach. The server refuses it too; this warns first. A saved account
 * matches only when both host and login do, so an unknown host fails closed.
 */
export function useProjectAccountConflict(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly active: boolean;
  readonly hostAccountHost: string | null;
  readonly hostAccount: string | null;
}) {
  const { environmentId, projectId } = input;
  const checks = input.active && environmentId !== null && projectId !== null;
  const query = useEnvironmentQuery(
    checks
      ? sourceControlEnvironment.projectGitHubAccount({ environmentId, input: { projectId } })
      : null,
  );
  // A server from before this read has no saved account to read; it refuses the publish itself.
  const saved = query.unknownMethod ? null : query.data;
  const savedAccount = saved?.account ?? null;
  const sameHost =
    saved?.host != null &&
    input.hostAccountHost !== null &&
    saved.host.toLowerCase() === input.hostAccountHost.toLowerCase();
  const conflictingAccount =
    savedAccount !== null &&
    !(
      sameHost &&
      input.hostAccount !== null &&
      savedAccount.toLowerCase() === input.hostAccount.toLowerCase()
    )
      ? savedAccount
      : null;
  return {
    conflictingAccount,
    savedAccount,
    verified: !checks || query.unknownMethod || query.data !== null,
    error: query.error,
    refresh: query.refresh,
  };
}

export function PublishAccountConflict(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly account: string;
  readonly hostAccount: string | null;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const canChange = useAtomValue(
    sourceControlEnvironment.setProjectGitHubAccount.permissionAtom(props.environmentId),
  );
  const setAccount = useAtomCommand(sourceControlEnvironment.setProjectGitHubAccount, {
    reportFailure: false,
  });
  const [clearing, setClearing] = useState(false);
  const [revealed, setRevealed] = useState(false);

  const clear = async () => {
    setClearing(true);
    const result = await setAccount({
      environmentId: props.environmentId,
      input: { projectId: props.projectId, account: null },
    });
    setClearing(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not clear the GitHub account`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
      return;
    }
    toastManager.add({
      type: "info",
      title: gt`GitHub account cleared for this project`,
      description: gt`Choose it again in the project's settings once the repository exists.`,
    });
    props.refresh();
  };

  return (
    <div
      role="alert"
      className="space-y-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
    >
      <p className="font-medium text-warning-foreground">
        <T>This project uses a different GitHub account</T>
      </p>
      <p className="text-muted-foreground">
        {props.hostAccount === null ? (
          <T>
            This project uses the GitHub account{" "}
            <RedactedLogin revealed={revealed} account={props.account} />, but publishing creates
            the repository as the host's default account. Clear the project's account to publish,
            then choose it again in project settings once the repository exists.
          </T>
        ) : (
          <T>
            This project uses the GitHub account{" "}
            <RedactedLogin revealed={revealed} account={props.account} />, but publishing creates
            the repository as <RedactedLogin revealed={revealed} account={props.hostAccount} />.
            Clear the project's account to publish, then choose it again in project settings once
            the repository exists.
          </T>
        )}
      </p>
      <div className="flex items-center gap-2">
        <Button
          size="xs"
          variant="outline"
          disabled={!canChange || clearing}
          onClick={() => void clear()}
        >
          <T>Clear project account</T>
        </Button>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={() => setRevealed((current) => !current)}
          aria-label={revealed ? gt`Hide GitHub accounts` : gt`Reveal GitHub accounts`}
          aria-pressed={revealed}
        >
          {revealed ? <EyeOffIcon /> : <EyeIcon />}
        </Button>
        {canChange ? null : (
          <span className="text-muted-foreground">
            <T>This connection cannot change a project's GitHub account.</T>
          </span>
        )}
      </div>
    </div>
  );
}

export function PublishAccountCheckFailed(props: {
  readonly message: string | null;
  readonly refresh: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
    >
      <p className="text-muted-foreground">
        {props.message ?? <T>Checking the project's GitHub account…</T>}
      </p>
      {props.message === null ? null : (
        <Button size="xs" variant="outline" onClick={props.refresh}>
          <T>Retry</T>
        </Button>
      )}
    </div>
  );
}
