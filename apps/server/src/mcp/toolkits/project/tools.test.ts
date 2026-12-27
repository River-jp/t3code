import { expect, it } from "@effect/vitest";

import { ProjectToolkit } from "./tools.ts";

it("an agent cannot choose the GitHub account a clone runs as", () => {
  const fields = Object.keys(ProjectToolkit.tools.t3_project_clone.parametersSchema.fields);
  expect(fields).toContain("destinationPath");
  expect(fields).not.toContain("githubAccount");
});
