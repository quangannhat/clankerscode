import { Effect, Schema } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { describe, expect, it } from "vitest";
import { ProjectConfig } from "../../orchestrator/schema.ts";
import { folderName, NewProjectForm, NewProjectFormEvents } from "./NewProjectForm.ts";

const { role } = HtmlLocator;
const button = (name: string) => role("button", { name });
const cleared = NewProjectFormEvents.Reported({ error: null });

const listing = (path: string, entries: ReadonlyArray<string>) => ({
  path,
  parent: "/home",
  home: "/home/me",
  isGitRepo: false,
  truncated: false,
  entries: entries.map((name) => ({ name, path: `${path}/${name}`, isGitRepo: true })),
});

const rocketShop = Schema.decodeUnknownSync(ProjectConfig)({
  id: "rocket-shop",
  name: "rocket-shop",
  cwd: "/home/me/rocket-shop",
});

describe("NewProjectForm", () => {
  it("picks a folder by browsing and names the project after it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(NewProjectForm, { creating: false });
        s.click(button("Create Project")).emitted(
          NewProjectFormEvents.Reported({
            error: "Invalid project configuration. Provide a name and working directory.",
          }),
        );

        // Browsing starts at home when no folder is typed yet
        s.click(button("Browse"));
        expect(s.queryInfo[0]?.args).toEqual({ path: null, run: 0 });
        // Home itself can fail, and "Go home" tries it again
        s.loadFailed("folder", "offline").click(button("Go home"));
        expect(s.queryInfo[0]?.args).toEqual({ path: null, run: 1 });
        s.loaded("folder", listing("/home/me", ["code"]));
        s.click(role("button", { name: /^code/ }));
        expect(s.queryInfo[0]?.args).toEqual({ path: "/home/me/code", run: 2 });

        // A folder that can't be read shows inside the browser
        s.loadFailed("folder", "EACCES")
          .expect(role("alert"))
          .toHaveText("Can't open /home/me/code: EACCES");
        s.click(button("Go home")).loaded("folder", listing("/home/me", ["rocket-shop"]));

        s.click(button("Use rocket-shop")).emitted(cleared);
        s.expect(role("group", { name: "Folder browser" })).toBeAbsent();
        s.click(button("Create Project")).emitted(
          NewProjectFormEvents.Submitted({
            project: rocketShop,
          }),
        );
        s.click(button("Cancel")).emitted(NewProjectFormEvents.Cancelled());
      }).pipe(Effect.scoped),
    ));

  it("names a project after its folder on Windows and elsewhere", () => {
    expect(folderName("C:\\Users\\me\\repo")).toBe("repo");
    expect(folderName("/home/me/repo/")).toBe("repo");
  });
});
