import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  createNew: vi.fn(),
  publish: vi.fn(),
  prompt: vi.fn(),
}));

vi.mock("~/state/projects", () => ({ projectEnvironment: { createNew: "createNew" } }));
vi.mock("~/state/sourceControl", () => ({
  sourceControlEnvironment: { publishRepository: "publishRepository" },
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === "createNew" ? state.createNew : state.publish),
}));
vi.mock("~/state/entities", () => ({ waitForProject: async () => ({}) }));
vi.mock("~/components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: vi.fn() },
}));
vi.mock("../components/ProjectGitHubAccountPromptHost", () => ({
  requestProjectGitHubAccountPrompt: state.prompt,
}));
vi.mock("../components/sourceControlAppAccessToast", () => ({
  suggestAppAccessForRemote: async () => undefined,
}));

import { render } from "../../test/render";
import { useNewProject } from "./useNewProject";

const environmentId = EnvironmentId.make("env");
const projectId = ProjectId.make("project");

function resetMocks() {
  state.createNew.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { projectId, workspaceRoot: "/workspace/demo" },
  });
  state.publish.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { repository: { nameWithOwner: "me/demo" }, remoteUrl: "https://github.com/me/demo" },
  });
  state.prompt.mockReset();
}

async function createProject(publishTo: unknown) {
  resetMocks();
  let create: ReturnType<typeof useNewProject> | undefined;
  function Probe() {
    create = useNewProject();
    return null;
  }
  await using _screen = await render(<Probe />);
  await create?.(
    { environmentId, name: "demo", publishTo: publishTo as never },
    async () => undefined,
  );
}

it("offers the GitHub account prompt for a new project that is not published", async () => {
  await createProject(null);
  expect(state.prompt).toHaveBeenCalledExactlyOnceWith({ environmentId, projectId });
  expect(state.publish).not.toHaveBeenCalled();
});

it("does not offer the prompt for a project published with the default account", async () => {
  await createProject({ definition: { kind: "github", label: "GitHub" }, owner: "me" });
  await vi.waitFor(() => expect(state.publish).toHaveBeenCalledOnce());
  expect(state.prompt).not.toHaveBeenCalled();
});
