import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectGitHubAccountResult } from "@t3tools/contracts/sourceControl";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    allowed: Atom.make(true),
    query: {
      data: null as ProjectGitHubAccountResult | null,
      error: null as string | null,
      isPending: false,
      refresh: vi.fn(),
    },
    set: vi.fn(),
    toast: vi.fn(),
  };
});

vi.mock(import("../../state/sourceControl"), () => ({
  sourceControlEnvironment: {
    projectGitHubAccount: () => "query",
    setProjectGitHubAccount: { permissionAtom: () => state.allowed },
  } as never,
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => state.query) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => state.set) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironments: (() => ({
    environments: [{ environmentId: "env", connection: { phase: "connected" } }],
  })) as never,
}));
vi.mock(import("../ui/toast"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});

import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import { ProjectGitHubAccountSettings } from "./ProjectGitHubAccountSettings";

const member = {
  id: ProjectId.make("project"),
  environmentId: EnvironmentId.make("env"),
  environmentLabel: "Local",
  physicalProjectKey: "env:/repo",
  workspaceRoot: "/repo",
  isScratch: false,
} as never;

const result = (overrides: Partial<ProjectGitHubAccountResult>): ProjectGitHubAccountResult => ({
  host: "github.com",
  hasRemote: true,
  account: null,
  accountSignedIn: true,
  candidates: [
    { account: "alice", active: true },
    { account: "bob", active: false },
  ],
  ...overrides,
});

async function setup(data: ProjectGitHubAccountResult | null, allowed = true) {
  state.query.data = data;
  state.query.error = null;
  state.query.refresh.mockReset();
  state.set.mockReset().mockResolvedValue({ _tag: "Success" });
  state.toast.mockReset();
  appAtomRegistry.set(state.allowed, allowed);
  return await render(
    <AppAtomRegistryProvider>
      <ProjectGitHubAccountSettings members={[member]} />
    </AppAtomRegistryProvider>,
  );
}

it("shows nothing for a checkout with no GitHub remote", async () => {
  await using screen = await setup(result({ host: null, candidates: [] }));
  expect(screen.container.querySelector("section")).toBeNull();
});

it("explains that a project with no remote yet applies the account once it has one", async () => {
  await using screen = await setup(result({ hasRemote: false }));
  await expect
    .element(
      screen.getByText(
        "This project has no remote yet. The account is used once it has a GitHub remote on github.com; a remote on another host needs a different account.",
      ),
    )
    .toBeInTheDocument();
});

it("shows no remote note for a project that has one", async () => {
  await using screen = await setup(result({}));
  await expect.element(screen.getByText(/This project has no remote yet/)).not.toBeInTheDocument();
});

it("saves a chosen account, and clears it with the default", async () => {
  await using screen = await setup(result({ account: "alice" }));
  await screen.getByRole("button", { name: "Reveal GitHub accounts" }).click();
  await screen.getByRole("combobox", { name: "GitHub account" }).click();
  await page.getByRole("option", { name: "bob" }).click();
  await vi.waitFor(() =>
    expect(state.set).toHaveBeenCalledWith({
      environmentId: "env",
      input: { projectId: "project", account: "bob" },
    }),
  );
  await vi.waitFor(() => expect(state.query.refresh).toHaveBeenCalled());

  await screen.getByRole("combobox", { name: "GitHub account" }).click();
  await page.getByRole("option", { name: "Default (host settings)" }).click();
  await vi.waitFor(() =>
    expect(state.set).toHaveBeenLastCalledWith({
      environmentId: "env",
      input: { projectId: "project", account: null },
    }),
  );
});

it("shows a saved account that is no longer signed in, and offers the default", async () => {
  await using screen = await setup(result({ account: "carol", accountSignedIn: false }));
  await screen.getByRole("button", { name: "Reveal GitHub accounts" }).click();
  await expect
    .element(screen.getByRole("combobox", { name: "GitHub account" }))
    .toHaveTextContent("carol (not signed in)");
  await screen.getByRole("button", { name: "Use default" }).click();
  await vi.waitFor(() =>
    expect(state.set).toHaveBeenCalledWith({
      environmentId: "env",
      input: { projectId: "project", account: null },
    }),
  );
});

it("reports a failed save and reads the setting again", async () => {
  await using screen = await setup(result({}));
  state.set.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("The account is not signed in."))),
  );
  await screen.getByRole("button", { name: "Reveal GitHub accounts" }).click();
  await screen.getByRole("combobox", { name: "GitHub account" }).click();
  await page.getByRole("option", { name: "bob" }).click();
  await vi.waitFor(() =>
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({ description: "The account is not signed in." }),
    ),
  );
  expect(state.query.refresh).toHaveBeenCalled();
});

it("disables the choice on a connection that cannot change projects", async () => {
  await using screen = await setup(result({ account: "alice" }), false);
  await expect.element(screen.getByRole("combobox", { name: "GitHub account" })).toBeDisabled();
  await expect
    .element(screen.getByText("This connection cannot change a project's GitHub account."))
    .toBeVisible();
});
