import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act, render, stubGlobal } from "../../test/render";
import { CommandPalette } from "./CommandPalette";
import { toastManager } from "./ui/toast";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId } from "../composerDraftStore";
import { primaryServerKeybindingsAtom } from "../state/server";
import { filesystemEnvironment } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { sourceControlEnvironment } from "../state/sourceControl";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";

const createdProject = {
  _tag: "Success",
  value: { projectId: "project-created", workspaceRoot: "/workspace/new-project" },
} as const;

const scopes = vi.hoisted(() => ({
  denied: undefined as string | undefined,
  sourceControl: undefined as unknown,
  isBrowsePending: false,
  lookupRepository: vi.fn(),
  startClone: vi.fn(),
  setAccount: vi.fn(),
  requestAccountPrompt: vi.fn(),
  hasRemote: false,
  projects: [] as EnvironmentProject[],
  remoteProviders: [] as ServerProvider[],
  browse: vi.fn().mockResolvedValue({ _tag: "Success", value: { entries: [] } }),
  moveWorkspace: vi.fn().mockResolvedValue({ _tag: "Success" }),
  createNewProject: vi.fn<() => Promise<typeof createdProject>>(),
  openDraft: vi.fn<(projectRef?: ReturnType<typeof scopeProjectRef>) => Promise<void>>(),
  addProject:
    vi.fn<
      (command?: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly projectId: ProjectId; readonly workspaceRoot: string };
      }) => Promise<{ _tag: "Success"; value: Partial<EnvironmentProject> }>
    >(),
  waitForProject: vi.fn<() => Promise<EnvironmentProject | undefined>>(),
}));
const setup = (deniedScope?: string, sourceControl?: unknown, isBrowsePending = false) => {
  scopes.denied = deniedScope;
  scopes.sourceControl = sourceControl;
  scopes.hasRemote = false;
  scopes.projects = [];
  scopes.remoteProviders = [];
  scopes.browse.mockClear();
  scopes.startClone.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { projectId: "project-cloned" },
  });
  scopes.setAccount.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  scopes.requestAccountPrompt.mockReset();
  scopes.moveWorkspace.mockClear();
  scopes.createNewProject.mockReset().mockResolvedValue(createdProject);
  scopes.openDraft.mockReset().mockResolvedValue(undefined);
  scopes.addProject.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { id: ProjectId.make("project-cloned") },
  });
  scopes.isBrowsePending = isBrowsePending;
  scopes.waitForProject.mockReset().mockResolvedValue(undefined);
};

const githubAvailable = {
  versionControlSystems: [],
  sourceControlProviders: [
    {
      kind: "github",
      label: "GitHub",
      status: "available",
      version: { _tag: "None" },
      installHint: "Install GitHub CLI",
      detail: { _tag: "None" },
      auth: {
        status: "authenticated",
        account: { _tag: "Some", value: "demo" },
        host: { _tag: "None" },
        detail: { _tag: "None" },
      },
    },
  ],
};

const githubWithAccounts = (options: { cloneWithAccount?: boolean; logins?: string[] } = {}) => ({
  ...githubAvailable,
  sourceControlProviders: [
    {
      ...githubAvailable.sourceControlProviders[0]!,
      auth: {
        ...githubAvailable.sourceControlProviders[0]!.auth,
        host: { _tag: "Some", value: "github.com" },
        accounts: (options.logins ?? ["work", "personal"]).map((account, index) => ({
          host: "github.com",
          account,
          active: index === 0,
          authenticated: true,
        })),
        ...(options.cloneWithAccount === false ? {} : { cloneWithAccount: true }),
      },
    },
  ],
});

vi.mock("./ProjectGitHubAccountPromptHost", () => ({
  requestProjectGitHubAccountPrompt: scopes.requestAccountPrompt,
}));
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === primaryServerKeybindingsAtom ? DEFAULT_RESOLVED_KEYBINDINGS : [],
}));
vi.mock("./ProjectFavicon", async (original) => ({
  ...(await original<typeof import("./ProjectFavicon")>()),
  ProjectFavicon: () => null,
}));
vi.mock("../hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "t3-chat", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("../hooks/useCustomThemes", () => ({ useCustomThemes: () => [] }));
vi.mock("../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => null,
    scratchWorkspaceRootFor: () => null,
  }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: scopes.openDraft,
  }),
  useNewThreadHandler: () => async () => undefined,
}));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({ useOpenPanelPullRequestUrl: () => null }));
vi.mock("../connection/useDesktopLocalBootstraps", () => ({ useDesktopLocalBootstraps: () => [] }));
vi.mock("../state/use-atom-command", () => ({
  // The add-project destination step starts a clone and follows its project id.
  useAtomCommand: (command: unknown) =>
    command === projectEnvironment.createNew
      ? scopes.createNewProject
      : command === projectEnvironment.create
        ? scopes.addProject
        : command === projectEnvironment.moveThreadWorkspace
          ? scopes.moveWorkspace
          : command === sourceControlEnvironment.startProjectClone
            ? scopes.startClone
            : command === sourceControlEnvironment.setProjectGitHubAccount
              ? scopes.setAccount
              : async () => ({ _tag: "Success", value: { projectId: "project-cloned" } }),
}));
vi.mock("../state/use-atom-query-runner", () => ({
  // Doubles as the add-project folder scan, which finds nothing to track.
  useAtomQueryRunner: (family: unknown) =>
    family === sourceControlEnvironment.repository ? scopes.lookupRepository : scopes.browse,
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: { projectCloneTracking: true } },
          settings: { addProjectBaseDirectory: "/workspace/" },
          newProjectsRoot: "/workspace/",
          providers: [],
        },
      },
      ...(scopes.hasRemote
        ? [
            {
              environmentId: "remote",
              label: "Build machine",
              connection: { phase: "connected" },
              entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
              serverConfig: {
                environment: { platform: { os: "linux" }, capabilities: {} },
                settings: { addProjectBaseDirectory: "/remote/" },
                providers: scopes.remoteProviders,
              },
            },
          ]
        : []),
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
  useEnvironmentProviders: () =>
    new Map([
      ["local", []],
      ["remote", scopes.remoteProviders],
    ]),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => scopes.projects,
  usePaletteThreadShells: () => [],
  readVisibleThreadShells: () => [],
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useEnvironmentThreadRefs: () => [],
  useServerConfigs: () => new Map(),
  useProjectOrganizationEnvironmentIds: () => new Set(),
  waitForProject: scopes.waitForProject,
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<typeof import("../state/queries")>()),
  useThreadSearch: (_environmentIds: unknown, query: string) => ({
    matches: [],
    query,
    isPending: false,
    isSettled: true,
    failed: false,
  }),
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: (_environmentId: unknown, scope: string) => scope !== scopes.denied,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/filesystem", async (original) => ({
  ...(await original<typeof import("../state/filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../state/query", async (original) => ({
  ...(await original<typeof import("../state/query")>()),
  useEnvironmentQuery: (atom: unknown) => {
    const remoteBrowse = (partialPath: string) =>
      filesystemEnvironment.browse({
        environmentId: EnvironmentId.make("remote"),
        input: { partialPath },
      });
    const data =
      scopes.hasRemote && atom === remoteBrowse("/remote/")
        ? { parentPath: "/remote", entries: [{ name: "app", fullPath: "/remote/app" }] }
        : scopes.hasRemote && atom === remoteBrowse("/remote/app/")
          ? { parentPath: "/remote/app", entries: [] }
          : atom ===
              sourceControlEnvironment.discovery({
                environmentId: EnvironmentId.make("local"),
                input: {},
              })
            ? scopes.sourceControl
            : undefined;
    return { data, isLoading: false, isPending: scopes.isBrowsePending };
  },
}));
vi.mock("./settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
}));

async function submitProjectAdd(source: string, input: string, draftId?: DraftId) {
  await act(() => openCommandPalette({ open: "add-project", ...(draftId && { draftId }) }));
  await page.getByText(source, { exact: true }).click();
  await page.getByRole("combobox").fill(input);
  await userEvent.keyboard("{Enter}");
}

const environmentId = EnvironmentId.make("local");

it("rejects a picked POSIX folder whose name ends in a space instead of adding its sibling", async () => {
  setup();
  scopes.projects = [
    {
      id: ProjectId.make("demo"),
      environmentId,
      title: "demo",
      workspaceRoot: "/workspace/demo",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:00:00.000Z",
    },
  ];
  using _bridge = stubGlobal("desktopBridge", {
    getWslState: async () => null,
    pickFolder: async () => "/workspace/demo ",
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  using toast = vi.spyOn(toastManager, "add");
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("Local folder", { exact: true }).click();
  await act(() =>
    (page.getByRole("button", { name: /Open in/ }).element() as HTMLButtonElement).click(),
  );

  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        description:
          "This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.",
      }),
    ),
  );
  expect(scopes.addProject).not.toHaveBeenCalled();
  expect(scopes.openDraft).not.toHaveBeenCalled();
});

it.each([
  {
    submits: ["next", "right"],
    replies: [
      ["next", 0],
      ["right", 1],
    ],
    opens: "right",
  },
] as const)("opens only the newest folder when replies arrive %j", async (row) => {
  setup();
  const pending = new Map<string, PromiseWithResolvers<void>>();
  scopes.addProject.mockImplementation(async (command) => {
    if (!command) throw new Error("Missing create command");
    const reply = Promise.withResolvers<void>();
    pending.set(command.input.workspaceRoot, reply);
    await reply.promise;
    return { _tag: "Success", value: { id: command.input.projectId } };
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const [first, ...rest] = row.submits;
  await submitProjectAdd("Local folder", `/workspace/${first}`);
  for (const name of rest) {
    await page.getByRole("combobox").fill(`/workspace/${name}`);
    await userEvent.keyboard("{Enter}");
  }
  for (const [name, opens] of row.replies) {
    await act(async () => {
      const reply = pending.get(`/workspace/${name}`);
      reply?.resolve();
      await reply?.promise;
    });
    expect(scopes.openDraft).toHaveBeenCalledTimes(opens);
  }
  const creates = scopes.addProject.mock.calls.map(([command]) => command);
  expect(creates.map((command) => [command?.environmentId, command?.input.workspaceRoot])).toEqual([
    [environmentId, "/workspace/next"],
    [environmentId, "/workspace/right"],
  ]);
  const opened = creates.find(
    (command) => command?.input.workspaceRoot === `/workspace/${row.opens}`,
  );
  expect(scopes.openDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ environmentId, projectId: opened?.input.projectId }),
  );
});

it("starts a grouped project's thread on the checkout whose machine has a usable provider", async () => {
  setup();
  scopes.hasRemote = true;
  scopes.remoteProviders = [
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-13T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ];
  const checkout = {
    id: ProjectId.make("demo-local"),
    environmentId,
    title: "demo",
    workspaceRoot: "/workspace/demo",
    repositoryIdentity: {
      canonicalKey: "github.com/example/demo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/example/demo.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
  } satisfies EnvironmentProject;
  const usable = {
    ...checkout,
    id: ProjectId.make("demo-remote"),
    environmentId: EnvironmentId.make("remote"),
    workspaceRoot: "/remote/demo",
  };
  scopes.projects = [checkout, usable];
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "new-thread-in" }));
  await page.getByRole("option", { name: /demo/ }).click();

  await vi.waitFor(() => expect(scopes.openDraft).toHaveBeenCalledOnce());
  expect(scopes.openDraft).toHaveBeenCalledWith(scopeProjectRef(usable.environmentId, usable.id));
});

describe("choosing a GitHub account when adding a project", () => {
  const accountPicker = () => page.getByRole("combobox", { name: "GitHub account" });
  // The test page has no stylesheet, so the dialog's backdrop covers it and only keys can open the select.
  const chooseAccount = async (name: string) => {
    (accountPicker().element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await page.getByRole("option", { name }).click();
  };

  it("offers the picker only with several accounts on a server that applies the choice", async () => {
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    for (const row of [
      { discovery: githubWithAccounts(), offered: true },
      { discovery: githubWithAccounts({ logins: ["work"] }), offered: false },
      { discovery: githubWithAccounts({ cloneWithAccount: false }), offered: false },
    ]) {
      setup(undefined, row.discovery);
      await act(() => openCommandPalette({ open: "add-project" }));
      await page.getByText("Local folder", { exact: true }).click();
      await page.getByRole("combobox", { name: /./ }).first().fill("/workspace/picker");
      if (row.offered) await expect.element(accountPicker()).toBeVisible();
      else await expect.element(accountPicker()).not.toBeInTheDocument();
      await userEvent.keyboard("{Escape}");
    }
  });

  it("hides the picker without permission to add projects", async () => {
    setup(AuthOrchestrationOperateScope, githubWithAccounts());
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project" }));
    await page.getByText("Local folder", { exact: true }).click();
    await expect.element(accountPicker()).not.toBeInTheDocument();
  });

  it("saves the chosen account on an added folder and skips the prompt", async () => {
    setup(undefined, githubWithAccounts());
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project" }));
    await page.getByText("Local folder", { exact: true }).click();
    await page.getByRole("combobox", { name: /./ }).first().fill("/workspace/picked");
    await chooseAccount("Account 2");
    await page.getByRole("combobox", { name: /./ }).first().fill("/workspace/picked");
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(scopes.setAccount).toHaveBeenCalledOnce());
    const created = scopes.addProject.mock.calls[0] as unknown as [
      { input: { projectId: string } },
    ];
    expect(scopes.setAccount).toHaveBeenCalledWith({
      environmentId: "local",
      input: { projectId: created[0].input.projectId, account: "personal" },
    });
    expect(scopes.requestAccountPrompt).not.toHaveBeenCalled();
  });

  it("keeps the default account without saving one, and without asking again", async () => {
    setup(undefined, githubWithAccounts());
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project" }));
    await page.getByText("Local folder", { exact: true }).click();
    await page.getByRole("combobox", { name: /./ }).first().fill("/workspace/default");
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(scopes.addProject).toHaveBeenCalledOnce());
    expect(scopes.setAccount).not.toHaveBeenCalled();
    expect(scopes.requestAccountPrompt).not.toHaveBeenCalled();
  });

  it("asks afterwards, as before, when no picker was shown", async () => {
    setup(undefined, githubWithAccounts({ logins: ["work"] }));
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project" }));
    await page.getByText("Local folder", { exact: true }).click();
    await page.getByRole("combobox", { name: /./ }).first().fill("/workspace/plain");
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(scopes.requestAccountPrompt).toHaveBeenCalledOnce());
    expect(scopes.setAccount).not.toHaveBeenCalled();
  });

  it("warns when the project was added but the account could not be saved", async () => {
    using toast = vi.spyOn(toastManager, "add");
    setup(undefined, githubWithAccounts());
    scopes.setAccount.mockResolvedValue({ _tag: "Failure", cause: Cause.fail(new Error("no")) });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project" }));
    await page.getByText("Local folder", { exact: true }).click();
    await page.getByRole("combobox", { name: /./ }).first().fill("/workspace/warned");
    await chooseAccount("Account 1");
    await page.getByRole("combobox", { name: /./ }).first().fill("/workspace/warned");
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "warning", title: "GitHub account not saved" }),
      ),
    );
  });

  it("looks a repository up and clones it as the chosen account", async () => {
    setup(undefined, githubWithAccounts());
    const repository = AsyncResult.success({
      provider: "github",
      nameWithOwner: "example/private",
      url: "https://github.com/example/private",
      sshUrl: "git@github.com:example/private.git",
    });
    scopes.lookupRepository.mockReset().mockResolvedValue(repository);
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project" }));
    await page.getByRole("option", { name: /^GitHub repository/ }).click();
    await chooseAccount("Account 2");
    await page.getByRole("combobox", { name: /./ }).first().fill("example/private");
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(scopes.lookupRepository).toHaveBeenCalledOnce());
    expect(scopes.lookupRepository).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          provider: "github",
          repository: "example/private",
          githubAccount: { host: "github.com", login: "personal" },
        },
      }),
    );
    await expect.element(accountPicker()).toBeVisible();
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(scopes.startClone).toHaveBeenCalledOnce());
    expect(scopes.startClone).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          remoteUrl: "https://github.com/example/private",
          githubAccount: { host: "github.com", login: "personal" },
        }),
      }),
    );
    expect(scopes.requestAccountPrompt).not.toHaveBeenCalled();
  });

  it("clones without an account when the default is kept", async () => {
    setup(undefined, githubWithAccounts());
    scopes.lookupRepository.mockReset().mockResolvedValue(
      AsyncResult.success({
        provider: "github",
        nameWithOwner: "example/public",
        url: "https://github.com/example/public",
        sshUrl: "git@github.com:example/public.git",
      }),
    );
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project" }));
    await page.getByRole("option", { name: /^GitHub repository/ }).click();
    await page.getByRole("combobox", { name: /./ }).first().fill("example/public");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(scopes.lookupRepository).toHaveBeenCalledOnce());
    expect(scopes.lookupRepository.mock.calls[0]?.[0].input).toEqual({
      provider: "github",
      repository: "example/public",
    });
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(scopes.startClone).toHaveBeenCalledOnce());
    expect(scopes.startClone.mock.calls[0]?.[0].input).not.toHaveProperty("githubAccount");
  });
});
