import { Option, Predicate, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ProjectConfig } from "../../orchestrator/schema.ts";
import { DirectoryListing } from "../../rpc/directories.ts";
import { slugifyId } from "../ControlPlaneLogic.ts";
import { callServer } from "../OrchestratorClient.ts";
import { Button, pathText } from "./parts.ts";

/** Lists a folder on the server; null is the home folder. A new `run` looks again. */
export class BrowseDirectory extends Query.Service<BrowseDirectory>()(
  "clankerscode/ui/BrowseDirectory",
  {
    args: { path: Schema.NullOr(Schema.String), run: Schema.Int },
    success: DirectoryListing,
    error: Schema.String,
    staleTime: "Infinity",
    idleTimeToLive: 0,
  },
) {
  static readonly layer = this.toLayer(
    callServer((client, { path }) => client.BrowseDirectory({ path })),
  );
}

const decodeProject = Schema.decodeUnknownOption(ProjectConfig);

/** The last segment of a path, for naming a project after its folder. */
export const folderName = (path: string): string =>
  path
    .split(/[\\/]/)
    .filter((part) => part.length > 0)
    .at(-1) ?? "";

export const NewProjectFormMessage = UiSchema.TaggedEnum({
  TypedFolder: { cwd: Schema.String },
  TypedName: { name: Schema.String },
  ClickedBrowse: {},
  ClickedHide: {},
  BrowsedFolder: { path: Schema.NullOr(Schema.String) },
  ChoseFolder: { path: Schema.String },
  Submitted: {},
  ClickedCancel: {},
});

export const NewProjectFormEvents = UiSchema.TaggedEnum({
  Submitted: { project: ProjectConfig },
  Cancelled: {},
  /** For the shared error banner; null clears it. */
  Reported: { error: Schema.NullOr(Schema.String) },
});
const cleared = NewProjectFormEvents.Reported({ error: null });

/** Names a folder on the server as a project, with a browser to find it. */
export const NewProjectForm = Html.component({
  name: "NewProjectForm",
  props: Schema.Struct({ creating: Schema.Boolean }),
  model: Schema.Struct({
    name: Schema.String,
    cwd: Schema.String,
    /** The folder being browsed, while the browser is open. */
    browsing: Schema.NullOr(Schema.Struct({ path: Schema.NullOr(Schema.String), run: Schema.Int })),
  }),
  message: NewProjectFormMessage,
  events: NewProjectFormEvents,
  queries: {
    folder: {
      query: BrowseDirectory,
      dropPrevious: true,
      args: ({ model }) => model.browsing ?? undefined,
    },
  },
}).make({
  init: () => ({ name: "", cwd: "", browsing: null }),
  update: {
    TypedFolder: ($, { cwd }) => $.evolve({ cwd }).emit(cleared),
    TypedName: ($, { name }) => $.evolve({ name }).emit(cleared),
    ClickedBrowse: ($) => {
      const typed = $.model.cwd.trim();
      return $.evolve({ browsing: { path: typed.length > 0 ? typed : null, run: 0 } });
    },
    ClickedHide: ($) => $.evolve({ browsing: null }),
    BrowsedFolder: ($, { path }) =>
      $.evolve({ browsing: { path, run: ($.model.browsing?.run ?? 0) + 1 } }),
    ChoseFolder: ($, { path }) =>
      $.set({
        name: $.model.name.trim().length > 0 ? $.model.name : folderName(path),
        cwd: path,
        browsing: null,
      }).emit(cleared),
    Submitted: ($) => {
      const name = $.model.name.trim();
      return $.emit(
        Option.match(decodeProject({ id: slugifyId(name), name, cwd: $.model.cwd.trim() }), {
          onNone: () =>
            NewProjectFormEvents.Reported({
              error: "Invalid project configuration. Provide a name and working directory.",
            }),
          onSome: (project) => NewProjectFormEvents.Submitted({ project }),
        }),
      );
    },
    ClickedCancel: ($) => $.emit(NewProjectFormEvents.Cancelled()),
  },
  view: (h, model) => {
    const go = (path: string | null) => NewProjectFormMessage.BrowsedFolder({ path });
    const chip = () => h.span.class("chip chip-git").children("git");

    const listing = (folder: DirectoryListing) =>
      h.div
        .attr("role", "group")
        .attr("aria-label", "Folder browser")
        .class("stack gap-8 card folder-browser")
        .children(
          h.div
            .class("row gap-6 folder-here")
            .children(
              h.span
                .class("folder-path")
                .attr("title", folder.path)
                .children(pathText(folder.path)),
              folder.isGitRepo && chip(),
            ),
          h.div.class("row wrap gap-8").children(
            Button(h)
              .class("btn btn-sm")
              .disabled(Predicate.isNull(folder.parent))
              .on("click", go(folder.parent))
              .children("↑ Up"),
            Button(h).class("btn btn-sm").on("click", go(folder.home)).children("~ Home"),
            Button(h)
              .class("btn btn-sm btn-primary")
              .on("click", NewProjectFormMessage.ChoseFolder({ path: folder.path }))
              .children("Use this folder"),
          ),
          h.ul
            .attr("aria-label", "Folders")
            .class("plain folder-list")
            .children(
              folder.entries.length === 0 &&
                h.li.class("folder-browser-note").children("No folders here"),
              folder.truncated &&
                h.li
                  .class("folder-browser-note")
                  .children("Too many folders to list them all; type the path instead."),
              folder.entries.map((entry) =>
                h.li
                  .key(entry.path)
                  .class("row gap-4")
                  .children(
                    Button(h)
                      .class("row gap-6 clip folder-open")
                      .on("click", go(entry.path))
                      .children(
                        h.span.class("muted").attr("aria-hidden", "true").children("▸"),
                        entry.name,
                        entry.isGitRepo && chip(),
                      ),
                    entry.isGitRepo &&
                      Button(h)
                        .class("btn btn-sm")
                        .attr("aria-label", `Use ${entry.name}`)
                        .on("click", NewProjectFormMessage.ChoseFolder({ path: entry.path }))
                        .children("Use"),
                  ),
              ),
            ),
        );

    return h.form
      .attr("aria-label", "New project")
      .class("stack gap-8 project-form")
      .on("submit", NewProjectFormMessage.Submitted())
      .children(
        h.h2.class("project-title").children("New project"),
        h.label.class("eyebrow").attr("for", "new-project-dir").children("Folder"),
        h.div.class("gap-6 folder-field").children(
          h.input
            .id("new-project-dir")
            .attr("placeholder", "/path/to/repo")
            .value(model.cwd)
            .on("input", ({ value }) => NewProjectFormMessage.TypedFolder({ cwd: value })),
          Button(h)
            .class("btn")
            .on(
              "click",
              model.browsing
                ? NewProjectFormMessage.ClickedHide()
                : NewProjectFormMessage.ClickedBrowse(),
            )
            .children(model.browsing ? "Hide" : "Browse"),
        ),
        model.browsing &&
          AsyncResult.matchWithWaiting(h.queries.folder, {
            onWaiting: () =>
              h.div
                .attr("role", "status")
                .class("stack gap-8 card folder-browser folder-browser-note")
                .children("Looking…"),
            onError: (message) =>
              h.div.class("stack gap-8 card folder-browser").children(
                h.p
                  .attr("role", "alert")
                  .class("folder-error")
                  .children(`Can't open ${model.browsing?.path ?? "~"}: ${message}`),
                Button(h).class("btn btn-sm").on("click", go(null)).children("Go home"),
              ),
            onDefect: () => null,
            onSuccess: ({ value }) => listing(value),
          }),
        h.label.class("eyebrow").attr("for", "new-project-name").children("Name"),
        h.input
          .id("new-project-name")
          .attr("placeholder", "Defaults to the folder name")
          .value(model.name)
          .on("input", ({ value }) => NewProjectFormMessage.TypedName({ name: value })),
        h.div
          .class("row wrap gap-8")
          .children(
            h.button
              .attr("type", "submit")
              .class("btn btn-primary")
              .disabled(h.props.creating)
              .children("Create Project"),
            Button(h)
              .class("btn")
              .on("click", NewProjectFormMessage.ClickedCancel())
              .children("Cancel"),
          ),
      );
  },
});
