import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type ProjectGitHubAccountCandidate,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";
import { create } from "zustand";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentScopeDenied } from "../state/session";
import { sourceControlEnvironment } from "../state/sourceControl";
import { useAtomCommand } from "../state/use-atom-command";
import { RedactedLogin } from "./settings/SourceControlAccountSettings";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogDescription,
} from "./ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { toastManager } from "./ui/toast";

interface AccountPrompt {
  readonly ref: ScopedProjectRef;
  readonly host: string;
  readonly candidates: ReadonlyArray<ProjectGitHubAccountCandidate>;
}

// A project is asked about once per session, so `asked` outlives the queue.
const usePrompts = create<{
  asked: ReadonlySet<string>;
  queue: ReadonlyArray<AccountPrompt>;
}>(() => ({ asked: new Set(), queue: [] }));

/**
 * Offers a newly added project the choice of GitHub account, when its checkout has a GitHub
 * remote or none yet, no account is chosen yet, and more than one account is signed in on that
 * host. A project whose repository the default account publishes must not be offered this: the
 * repository, its owner and the push all use the default credential.
 */
export function requestProjectGitHubAccountPrompt(ref: ScopedProjectRef): void {
  const key = scopedProjectKey(ref);
  if (usePrompts.getState().asked.has(key)) return;
  // The server refuses the save without Operate scope, so a prompt could only fail. Only a host
  // that has answered without the scope counts: a session still loading must not drop the prompt.
  if (readEnvironmentScopeDenied(ref.environmentId, AuthOrchestrationOperateScope)) return;
  usePrompts.setState(({ asked }) => ({ asked: new Set(asked).add(key) }));
  void queuePrompt(ref);
}

async function queuePrompt(ref: ScopedProjectRef) {
  const result = await executeAtomQuery(
    appAtomRegistry,
    sourceControlEnvironment.projectGitHubAccount({
      environmentId: ref.environmentId,
      input: { projectId: ref.projectId },
    }),
    { label: "Read project GitHub account", reportFailure: false, refresh: true },
  );
  if (result._tag !== "Success") return;
  const { host, account, candidates } = result.value;
  if (host === null || account !== null || candidates.length < 2) return;
  usePrompts.setState(({ queue }) => ({ queue: [...queue, { ref, host, candidates }] }));
}

function finish() {
  usePrompts.setState(({ queue }) => ({ queue: queue.slice(1) }));
}

export function ProjectGitHubAccountPromptHost() {
  const prompt = usePrompts((state) => state.queue[0]);
  return prompt ? (
    <ProjectGitHubAccountPrompt key={scopedProjectKey(prompt.ref)} prompt={prompt} />
  ) : null;
}

function ProjectGitHubAccountPrompt({ prompt }: { prompt: AccountPrompt }) {
  const gt = useGT();
  const setAccount = useAtomCommand(sourceControlEnvironment.setProjectGitHubAccount, {
    reportFailure: false,
  });
  const [selected, setSelected] = useState(
    () =>
      (prompt.candidates.find((candidate) => candidate.active) ?? prompt.candidates[0])?.account,
  );
  const [revealed, setRevealed] = useState(false);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (selected === undefined) return;
    setSaving(true);
    const result = await setAccount({
      environmentId: prompt.ref.environmentId,
      input: { projectId: prompt.ref.projectId, account: selected },
    });
    setSaving(false);
    if (result._tag === "Success") {
      finish();
      return;
    }
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Could not set the GitHub account`,
      ...(error instanceof Error ? { description: error.message } : {}),
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) finish();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Which GitHub account should this project use?</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Several accounts are signed in on <Var>{prompt.host}</Var>. T3 Code uses the one you
              choose for this project's pull requests and issues. You can change it later in the
              project's settings.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex items-center gap-2">
            <Select
              value={selected}
              disabled={saving}
              onValueChange={(value) => {
                if (typeof value === "string") setSelected(value);
              }}
            >
              <SelectTrigger aria-label={gt`GitHub account`}>
                <SelectValue>
                  {(value: string) => <RedactedLogin revealed={revealed} account={value} />}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {prompt.candidates.map((candidate, index) => (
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
            <Button
              size="icon-xs"
              variant="ghost-muted"
              onClick={() => setRevealed((current) => !current)}
              aria-label={revealed ? gt`Hide GitHub accounts` : gt`Reveal GitHub accounts`}
              aria-pressed={revealed}
            >
              {revealed ? <EyeOffIcon /> : <EyeIcon />}
            </Button>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={finish}>
            <T>Keep default</T>
          </Button>
          <Button disabled={saving || selected === undefined} onClick={() => void save()}>
            <T>Use this account</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
