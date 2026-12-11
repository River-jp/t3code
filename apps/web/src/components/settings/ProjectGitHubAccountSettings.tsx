import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { RedactedLogin } from "./SourceControlAccountSettings";

/** Sentinel select value for "follow the host's setting"; logins never contain spaces. */
const HOST_DEFAULT = "host default";

/** The GitHub account each checkout reads GitHub as, when it should differ from the host's. */
export function ProjectGitHubAccountSettings({
  members,
}: {
  members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const checkouts = members.filter((member) => !member.isScratch);
  return checkouts.map((member) => (
    <CheckoutGitHubAccount
      key={member.physicalProjectKey}
      member={member}
      showCheckout={checkouts.length > 1}
    />
  ));
}

function CheckoutGitHubAccount({
  member,
  showCheckout,
}: {
  member: SidebarProjectGroupMember;
  showCheckout: boolean;
}) {
  const gt = useGT();
  const environmentId = member.environmentId;
  const { environments } = useEnvironments();
  const isConnected =
    environments.find((entry) => entry.environmentId === environmentId)?.connection.phase ===
    "connected";
  const canChange = useAtomValue(
    sourceControlEnvironment.setProjectGitHubAccount.permissionAtom(environmentId),
  );
  const query = useEnvironmentQuery(
    sourceControlEnvironment.projectGitHubAccount({
      environmentId,
      input: { projectId: member.id },
    }),
  );
  const setAccount = useAtomCommand(sourceControlEnvironment.setProjectGitHubAccount, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const [revealed, setRevealed] = useState(false);

  // A failed first read is not a checkout without a GitHub remote.
  if (query.data === null && query.error !== null) {
    return (
      <SettingsSection id="project-github-account" title={gt`GitHub account`}>
        <SettingsRow
          title={gt`Could not load the GitHub account`}
          description={query.error}
          control={
            <Button size="xs" variant="outline" onClick={query.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }
  const data = query.data;
  if (data === null || data.host === null) return null;
  const host = data.host;

  const save = async (account: string | null) => {
    setSaving(true);
    const result = await setAccount({
      environmentId,
      input: { projectId: member.id, account },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not change the GitHub account`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
    query.refresh();
  };

  const saved = data.account;
  const signedOut = saved !== null && !data.accountSignedIn;
  const choices = data.candidates;
  const noAccounts = saved === null && choices.length === 0;
  const disabled = !canChange || !isConnected || saving || query.isPending;

  return (
    <SettingsSection
      id="project-github-account"
      title={gt`GitHub account`}
      headerAction={
        saved !== null || choices.length > 0 ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            onClick={() => setRevealed((current) => !current)}
            aria-label={revealed ? gt`Hide GitHub accounts` : gt`Reveal GitHub accounts`}
            aria-pressed={revealed}
          >
            {revealed ? <EyeOffIcon /> : <EyeIcon />}
          </Button>
        ) : undefined
      }
    >
      <SettingsRow
        title={gt`Account for ${{ host }}`}
        description={
          <>
            <T>
              GitHub requests for this project, such as pull requests and issues, use this account.
              Git pushes and the terminal are not affected.
            </T>
            {showCheckout ? (
              <span className="mt-1 block truncate">
                {member.environmentLabel ?? gt`Environment`} · {member.workspaceRoot}
              </span>
            ) : null}
          </>
        }
        control={
          noAccounts ? (
            <span className="text-xs text-muted-foreground">
              <T>No signed-in accounts</T>
            </span>
          ) : (
            <div className="w-64 max-w-full">
              <Select
                value={saved ?? HOST_DEFAULT}
                disabled={disabled}
                onValueChange={(value) => {
                  if (typeof value !== "string") return;
                  const next = value === HOST_DEFAULT ? null : value;
                  if (next !== saved) void save(next);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`GitHub account`}>
                  <SelectValue>
                    {(value: string) =>
                      value === HOST_DEFAULT ? (
                        <T>Default (host settings)</T>
                      ) : value === saved && signedOut ? (
                        <span className="flex min-w-0 items-center gap-1">
                          <T>
                            <RedactedLogin revealed={revealed} account={value} /> (not signed in)
                          </T>
                        </span>
                      ) : (
                        <RedactedLogin revealed={revealed} account={value} />
                      )
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value={HOST_DEFAULT}>
                    <T>Default (host settings)</T>
                  </SelectItem>
                  {signedOut && saved !== null ? (
                    <SelectItem value={saved}>
                      <T>
                        <RedactedLogin revealed={revealed} account={saved} /> (not signed in)
                      </T>
                    </SelectItem>
                  ) : null}
                  {choices.map((candidate, index) => (
                    <SelectItem key={candidate.account} value={candidate.account}>
                      <RedactedLogin
                        revealed={revealed}
                        account={candidate.account}
                        label={gt`Account ${{ number: index + 1 }}`}
                      />
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          )
        }
      />
      {data.hasRemote ? null : (
        <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
          <T>
            This project has no remote yet. The account is used once it has a GitHub remote on{" "}
            <Var>{host}</Var>; a remote on another host needs a different account.
          </T>
        </p>
      )}
      {signedOut ? (
        <div className="flex items-center justify-between gap-3 px-3 py-2 sm:px-4">
          <p className="text-xs text-warning">
            <T>
              The chosen account is no longer signed in to <Var>{host}</Var>, so GitHub requests for
              this project stop. Sign in again with{" "}
              <code className="rounded bg-muted px-1 py-px text-2xs">
                gh auth login --hostname <Var>{host}</Var>
              </code>
              , or choose another account.
            </T>
          </p>
          <Button size="xs" variant="outline" disabled={disabled} onClick={() => void save(null)}>
            <T>Use default</T>
          </Button>
        </div>
      ) : null}
      {noAccounts ? (
        <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
          <T>
            Sign in with{" "}
            <code className="rounded bg-muted px-1 py-px text-2xs">
              gh auth login --hostname <Var>{host}</Var>
            </code>{" "}
            on the server host to choose an account for this project.
          </T>
        </p>
      ) : null}
      {!canChange ? (
        <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
          <T>This connection cannot change a project's GitHub account.</T>
        </p>
      ) : null}
      {query.error ? (
        <p role="alert" className="px-3 py-2 text-xs text-warning-foreground sm:px-4">
          {query.error}
        </p>
      ) : null}
    </SettingsSection>
  );
}
