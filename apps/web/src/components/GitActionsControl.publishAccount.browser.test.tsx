import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type ProjectGitHubAccountResult,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  const listeners = new Set<() => void>();
  const account = {
    data: null as ProjectGitHubAccountResult | null,
    error: null as string | null,
    refresh: vi.fn(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setData: (data: ProjectGitHubAccountResult | null) => {
      account.data = data;
      for (const listener of listeners) listener();
    },
  };
  return {
    allowed: Atom.make(true),
    account,
    set: vi.fn(),
    publish: vi.fn(),
  };
});

vi.mock(import("../state/sourceControl"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    sourceControlEnvironment: {
      ...actual.sourceControlEnvironment,
      discovery: () => "discovery",
      projectGitHubAccount: () => "account",
      setProjectGitHubAccount: { permissionAtom: () => state.allowed },
    } as never,
  };
});
vi.mock(import("../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: ((atom: unknown) => {
    const data = useSyncExternalStore(state.account.subscribe, () => state.account.data);
    return atom === "account"
      ? { data, error: state.account.error, isPending: false, refresh: state.account.refresh }
      : {
          data: {
            sourceControlProviders: [
              {
                kind: SourceControlProviderKind.make("github"),
                label: "GitHub",
                status: "available",
                version: Option.none(),
                installHint: "Install GitHub",
                detail: Option.none(),
                auth: {
                  status: "authenticated",
                  account: Option.some("alice"),
                  host: Option.some("github.com"),
                  detail: Option.none(),
                },
              },
            ],
          },
        };
  }) as never,
}));
vi.mock(import("../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => state.set) as never,
}));
vi.mock(import("../state/sourceControlActions"), async (importOriginal) => ({
  ...(await importOriginal()),
  useSourceControlPublishRepositoryAction: (() => ({
    isAllowed: true,
    isPending: false,
    run: state.publish,
  })) as never,
}));

import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { render } from "../../test/render";
import { PublishRepositoryDialog } from "./GitActionsControl";

const result = (overrides: Partial<ProjectGitHubAccountResult>): ProjectGitHubAccountResult => ({
  host: "github.com",
  hasRemote: false,
  account: null,
  accountSignedIn: true,
  candidates: [
    { account: "alice", active: true },
    { account: "bob", active: false },
  ],
  ...overrides,
});

async function openPublishStep(
  data: ProjectGitHubAccountResult | null,
  { allowed = true, error = null }: { allowed?: boolean; error?: string | null } = {},
) {
  state.account.setData(data);
  state.account.error = error;
  state.account.refresh.mockReset();
  state.set.mockReset().mockImplementation(async () => {
    state.account.setData(data === null ? null : { ...data, account: null });
    return { _tag: "Success" };
  });
  state.publish.mockReset().mockReturnValue(new Promise(() => {}));
  appAtomRegistry.set(state.allowed, allowed);
  const screen = await render(
    <AppAtomRegistryProvider>
      <PublishRepositoryDialog
        open
        onOpenChange={() => {}}
        environmentId={EnvironmentId.make("env")}
        threadRef={null}
        gitCwd="/repo"
        projectId={ProjectId.make("project")}
        offeredProviders={undefined}
      />
    </AppAtomRegistryProvider>,
  );
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("textbox", { name: "Repository" }).fill("alice/app");
  return screen;
}

const publishButton = () => page.getByRole("button", { name: "Publish", exact: true });

it("warns instead of publishing when the project reads GitHub as another account", async () => {
  await using _screen = await openPublishStep(result({ account: "bob" }));
  const alert = page.getByRole("alert");
  await expect.element(alert).toBeVisible();
  const text = () => alert.element().textContent ?? "";
  expect(text()).toContain("Clear the project's account to publish");
  expect(text()).not.toMatch(/bob|alice/);
  await page.getByRole("button", { name: "Reveal GitHub accounts" }).click();
  expect(text()).toMatch(/GitHub account bob, but .* as alice\./);
  await expect.element(publishButton()).toBeDisabled();
  expect(state.publish).not.toHaveBeenCalled();
});

it("clears the project's account, then publishes", async () => {
  await using _screen = await openPublishStep(result({ account: "bob" }));
  await page.getByRole("button", { name: "Clear project account" }).click();
  expect(state.set).toHaveBeenCalledWith({
    environmentId: "env",
    input: { projectId: "project", account: null },
  });
  await vi.waitFor(() => expect(state.account.refresh).toHaveBeenCalled());
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await publishButton().click();
  expect(state.publish).toHaveBeenCalledOnce();
});

it("leaves the explanation up when the connection cannot change the account", async () => {
  await using _screen = await openPublishStep(result({ account: "bob" }), { allowed: false });
  await expect.element(page.getByRole("button", { name: "Clear project account" })).toBeDisabled();
  await expect
    .element(page.getByText("This connection cannot change a project's GitHub account."))
    .toBeVisible();
  await expect.element(publishButton()).toBeDisabled();
});

it("publishes as before when the saved account is the publisher", async () => {
  await using _screen = await openPublishStep(result({ account: "Alice" }));
  expect(page.getByRole("alert").query()).toBeNull();
  await publishButton().click();
  expect(state.publish).toHaveBeenCalledOnce();
});

it("publishes as before when the project has no saved account", async () => {
  await using _screen = await openPublishStep(result({}));
  expect(page.getByRole("alert").query()).toBeNull();
  await publishButton().click();
  expect(state.publish).toHaveBeenCalledOnce();
});

it("does not publish while the project's account could not be read", async () => {
  await using _screen = await openPublishStep(null, { error: "Offline" });
  await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect.element(publishButton()).toBeDisabled();
  expect(state.publish).not.toHaveBeenCalled();
});
