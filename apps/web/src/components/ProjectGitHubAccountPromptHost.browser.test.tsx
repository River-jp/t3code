import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectGitHubAccountResult } from "@t3tools/contracts/sourceControl";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

// The popup sits above the dialog's backdrop only with the app's styles.
import "~/index.css";

const state = vi.hoisted(() => ({
  result: null as unknown as ProjectGitHubAccountResult,
  // Only a host that has answered without the scope denies; a pending session does not.
  denied: false,
  deniedCheck: vi.fn(),
  read: vi.fn(),
  set: vi.fn(),
}));

vi.mock(import("../state/sourceControl"), () => ({
  sourceControlEnvironment: {
    projectGitHubAccount: (request: unknown) => request,
  } as never,
}));
vi.mock(import("../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  readEnvironmentScopeDenied: ((environmentId: unknown, scope: unknown) => {
    state.deniedCheck(environmentId, scope);
    return state.denied;
  }) as never,
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  executeAtomQuery: ((_registry: unknown, request: unknown) => {
    state.read(request);
    return Promise.resolve({ _tag: "Success", value: state.result });
  }) as never,
}));
vi.mock(import("../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => state.set) as never,
}));

import { newProjectId } from "../lib/utils";
import { render } from "../../test/render";
import {
  ProjectGitHubAccountPromptHost,
  requestProjectGitHubAccountPrompt,
} from "./ProjectGitHubAccountPromptHost";

const environmentId = EnvironmentId.make("env");
const newRef = () => ({ environmentId, projectId: newProjectId() });

const twoAccounts: ProjectGitHubAccountResult = {
  host: "github.com",
  hasRemote: true,
  account: null,
  accountSignedIn: true,
  candidates: [
    { account: "alice", active: true },
    { account: "bob", active: false },
  ],
};

async function setup(result: ProjectGitHubAccountResult) {
  state.result = result;
  state.denied = false;
  state.read.mockReset();
  state.deniedCheck.mockReset();
  state.set.mockReset().mockResolvedValue({ _tag: "Success" });
  return await render(<ProjectGitHubAccountPromptHost />);
}

it("asks once for a new project with several accounts, and saves the chosen one", async () => {
  await using _screen = await setup(twoAccounts);
  const ref = newRef();
  requestProjectGitHubAccountPrompt(ref);
  requestProjectGitHubAccountPrompt(ref);

  await page.getByRole("button", { name: "Reveal GitHub accounts" }).click();
  await page.getByRole("combobox", { name: "GitHub account" }).click();
  await page.getByRole("option", { name: "bob" }).click();
  await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Use this account" }).click();

  await vi.waitFor(() =>
    expect(state.set).toHaveBeenCalledWith({
      environmentId,
      input: { projectId: ref.projectId, account: "bob" },
    }),
  );
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.read).toHaveBeenCalledOnce();
  expect(state.set).toHaveBeenCalledOnce();
});

it("saves nothing when the default is kept", async () => {
  await using _screen = await setup(twoAccounts);
  requestProjectGitHubAccountPrompt(newRef());
  await page.getByRole("button", { name: "Keep default" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.set).not.toHaveBeenCalled();
});

it("keeps the dialog open and reports a failed save", async () => {
  await using _screen = await setup(twoAccounts);
  state.set.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Not a candidate."))));
  requestProjectGitHubAccountPrompt(newRef());
  await page.getByRole("button", { name: "Use this account" }).click();
  await vi.waitFor(() => expect(state.set).toHaveBeenCalled());
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Keep default" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it.each([
  ["a single signed-in account", { candidates: [{ account: "alice", active: true }] }],
  ["an account already chosen", { account: "alice" }],
  ["no GitHub remote", { host: null, candidates: [] }],
])("does not ask for %s", async (_name, change) => {
  await using _screen = await setup({ ...twoAccounts, ...change });
  requestProjectGitHubAccountPrompt(newRef());
  await vi.waitFor(() => expect(state.read).toHaveBeenCalledOnce());
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("does not ask a client that may not change the account", async () => {
  await using _screen = await setup(twoAccounts);
  state.denied = true;
  requestProjectGitHubAccountPrompt(newRef());
  expect(state.deniedCheck).toHaveBeenCalledWith(environmentId, AuthOrchestrationOperateScope);
  expect(state.read).not.toHaveBeenCalled();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});
