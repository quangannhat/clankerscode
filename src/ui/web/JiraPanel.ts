import { Effect, Layer, Match, Option, Predicate, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Query, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ProjectId } from "../../orchestrator/schema.ts";
import {
  type JiraIssue,
  JiraIssueDetail,
  JiraKey,
  type JiraLink,
  JiraLinkInput,
  JiraLinkOverview,
  JiraProjectKey,
  JiraProjectList,
  JiraSearchResult,
  JiraStatus,
} from "../../rpc/jira.ts";
import {
  JiraAnyStatus,
  JiraAssigneeFilter,
  JiraFilter,
  JiraNotDone,
  JiraStatusFilter,
  tickedStatuses,
  toggleStatus,
} from "../../rpc/jiraFilter.ts";
import { JiraImportNote } from "../ControlPlaneLogic.ts";
import { callServer, liveFeed, toCompletion } from "../OrchestratorClient.ts";
import { Button } from "./parts.ts";

const decodeJiraProjectKey = Schema.decodeUnknownOption(JiraProjectKey);

/** Fetched afresh each time the panel opens, then only when a copy changes or you ask. */
const untilClosed = { error: Schema.String, staleTime: "Infinity", idleTimeToLive: 0 } as const;

/** Names projects and offers more to sync; asked for once. */
export const JIRA_DIALOG_ID = "jira-dialog";

export class ListJiraProjects extends Query.Service<ListJiraProjects>()(
  "clankerscode/ui/ListJiraProjects",
  { ...untilClosed, success: JiraProjectList, idleTimeToLive: "Infinity" },
) {
  static readonly layer = this.toLayer(callServer((client) => client.ListJiraProjects()));
}

/** Which Jira projects a project keeps synced locally. */
export class GetJiraLinks extends Query.Service<GetJiraLinks>()("clankerscode/ui/GetJiraLinks", {
  ...untilClosed,
  args: { projectId: ProjectId },
  success: JiraLinkOverview,
}) {
  static readonly layer = this.toLayer(callServer((client, args) => client.JiraLinks(args)));
}

export class GetJiraStatuses extends Query.Service<GetJiraStatuses>()(
  "clankerscode/ui/GetJiraStatuses",
  {
    ...untilClosed,
    args: { jiraProject: JiraProjectKey },
    success: Schema.Array(JiraStatus),
  },
) {
  static readonly layer = this.toLayer(callServer((client, args) => client.JiraStatuses(args)));
}

/** Pressing Search again is a new `run`, so it shows as one; a refresh repeats a run quietly. */
export class SearchJira extends Query.Service<SearchJira>()("clankerscode/ui/SearchJira", {
  ...untilClosed,
  args: { filter: JiraFilter, run: Schema.Int },
  success: JiraSearchResult,
}) {
  static readonly layer = this.toLayer(
    callServer((client, { filter }) => client.SearchJira({ filter })),
  );
}

export class GetJiraIssue extends Query.Service<GetJiraIssue>()("clankerscode/ui/GetJiraIssue", {
  ...untilClosed,
  args: { key: JiraKey, run: Schema.Int },
  success: JiraIssueDetail,
}) {
  static readonly layer = this.toLayer(
    callServer((client, { key }) => client.GetJiraIssue({ key })),
  );
}

/** Each of these answers with the project's whole link list, shown at once. */
const answersWithLinks = {
  success: JiraLinkOverview,
  error: Schema.String,
  invalidates: ({ projectId }: { readonly projectId: ProjectId }) => [
    GetJiraLinks.entry({ projectId }),
  ],
  writes: (overview: JiraLinkOverview, { projectId }: { readonly projectId: ProjectId }) => [
    GetJiraLinks.set({ projectId }, overview),
  ],
};

export class LinkJiraProject extends Command.Service<LinkJiraProject>()(
  "clankerscode/ui/LinkJiraProject",
  {
    args: JiraLinkInput,
    ...answersWithLinks,
  },
) {
  static readonly layer = this.toLayer(
    callServer((client, args) => toCompletion(client.LinkJiraProject(args))),
  );
}

export class UnlinkJiraProject extends Command.Service<UnlinkJiraProject>()(
  "clankerscode/ui/UnlinkJiraProject",
  {
    args: JiraLinkInput,
    ...answersWithLinks,
  },
) {
  static readonly layer = this.toLayer(
    callServer((client, args) => toCompletion(client.UnlinkJiraProject(args))),
  );
}

/** Syncs the project's Jira copies now; each finished sync comes back as `ChangedCopy`. */
export class SyncJiraCopies extends Command.Service<SyncJiraCopies>()(
  "clankerscode/ui/SyncJiraCopies",
  {
    args: { projectId: ProjectId },
    ...answersWithLinks,
  },
) {
  static readonly layer = this.toLayer(
    callServer((client, args) => toCompletion(client.SyncJira(args))),
  );
}

/** Asks again for the links, and for what's shown of `shown`, keeping it on screen meanwhile. */
export class RefreshJira extends Command.Service<RefreshJira>()("clankerscode/ui/RefreshJira", {
  args: { projectId: ProjectId, shown: Schema.NullOr(JiraProjectKey) },
  invalidates: ({ projectId, shown }) => [
    GetJiraLinks.entry({ projectId }),
    ...(Predicate.isNull(shown) ? [] : [GetJiraStatuses.entry({ jiraProject: shown }), SearchJira]),
  ],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

export const JiraPanelLayer = Layer.mergeAll(
  ListJiraProjects.layer,
  GetJiraLinks.layer,
  GetJiraStatuses.layer,
  SearchJira.layer,
  GetJiraIssue.layer,
  LinkJiraProject.layer,
  UnlinkJiraProject.layer,
  SyncJiraCopies.layer,
  RefreshJira.layer,
);

const JiraPanelModel = Schema.Struct({
  /** The Jira project picked last; shown while it's synced here. */
  project: Schema.NullOr(JiraProjectKey),
  assignee: JiraAssigneeFilter,
  /** Statuses picked in `project`; they mean nothing in another one. */
  status: JiraStatusFilter,
  /** Words as typed; searched on Enter or with the next filter change. */
  text: Schema.String,
  searched: Schema.Struct({ text: Schema.String, run: Schema.Int }),
  previewed: Schema.NullOr(Schema.Struct({ key: JiraKey, run: Schema.Int })),
});
type JiraPanelModel = typeof JiraPanelModel.Type;

export const JiraPanelMessage = UiSchema.TaggedEnum({
  TypedText: { text: Schema.String },
  /** A filter was picked, or Search pressed. */
  Searched: {
    project: Schema.NullOr(JiraProjectKey),
    assignee: JiraAssigneeFilter,
    status: JiraStatusFilter,
  },
  PreviewedIssue: { key: JiraKey },
  PickedIssues: { keys: Schema.Array(JiraKey) },
  ClickedImport: {},
  ClickedCancel: {},
  ClickedLink: { jiraProject: JiraProjectKey },
  Linked: { jiraProject: JiraProjectKey },
  ClickedUnlink: { jiraProject: JiraProjectKey },
  ClickedSync: {},
  ClickedRetry: {},
  /** A local copy finished syncing on the server. */
  ChangedCopy: { jiraProject: JiraProjectKey },
  ChangedLinks: {},
  FailedLinks: { message: Schema.String },
});

export const JiraPanelEvents = UiSchema.TaggedEnum({
  /** Filters worth reopening the panel with. */
  Searched: { filter: JiraFilter },
  Picked: { keys: Schema.Array(JiraKey) },
  Submitted: {},
  Cancelled: {},
  Failed: { message: Schema.String },
});

type Links = AsyncResult.AsyncResult<JiraLinkOverview, string>;

const linksOf = (links: Links): ReadonlyArray<JiraLink> =>
  Option.match(AsyncResult.value(links), { onNone: () => [], onSome: (o) => o.links });

/** Only synced projects are searched: the picked one, else the first. */
const shownLink = (model: JiraPanelModel, links: Links): JiraLink | undefined => {
  const synced = linksOf(links);
  return synced.find((l) => l.jiraProject === model.project) ?? synced[0];
};

const failedChange = (message: string) =>
  JiraPanelMessage.FailedLinks({ message: `Couldn't change Jira links: ${message}` });

/** What the panel searches, once it's known what's synced. */
const searchOf = (model: JiraPanelModel, links: Links): JiraFilter | undefined => {
  const project = shownLink(model, links)?.jiraProject;
  if (Predicate.isUndefined(project)) return undefined;
  const status = project === model.project ? model.status : JiraNotDone.make({});
  return { project, assignee: model.assignee, status, text: model.searched.text };
};

const failureOf = (result: AsyncResult.AsyncResult<unknown, string>): string =>
  Option.getOrElse(AsyncResult.error(result), () => "Something went wrong.");

const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const summaryOf = (issue: JiraIssue) =>
  issue.summary.trim().length > 0 ? issue.summary : "(no summary)";
const metaOf = (issue: JiraIssue) =>
  [issue.issueType, issue.assignee ?? "Unassigned"].filter((part) => part.length > 0).join(" · ");

const importLabel = (picked: number, importing: boolean): string => {
  if (importing) return "Importing…";
  if (picked === 0) return "Import";
  return `Import ${picked} as task${picked === 1 ? "" : "s"}`;
};

/**
 * Finds Jira work with filters, reads it and picks it. What's picked and the
 * import itself are the parent's, so an import outlives the panel.
 */
export const JiraPanel = Html.component({
  name: "JiraPanel",
  props: Schema.Struct({
    projectId: ProjectId,
    /** Picked keys, in the order they were picked; kept across searches. */
    picked: Schema.Array(JiraKey),
    /** Keys the project already has tasks for. */
    imported: Schema.Array(Schema.String),
    importing: Schema.Boolean,
    note: Schema.NullOr(JiraImportNote),
    /** The filters searched last, here or in another project. */
    remembered: Schema.NullOr(JiraFilter),
  }),
  model: JiraPanelModel,
  message: JiraPanelMessage,
  events: JiraPanelEvents,
  queries: {
    projects: { query: ListJiraProjects, args: () => ({}) },
    links: {
      query: GetJiraLinks,
      args: ({ props }) => ({ projectId: props.projectId }),
      // A refresh that fails keeps the links already shown, and says so.
      onChange: (result) =>
        AsyncResult.isFailure(result) && !result.waiting && Option.isSome(result.previousSuccess)
          ? JiraPanelMessage.FailedLinks({
              message: `Couldn't refresh Jira links: ${failureOf(result)}`,
            })
          : undefined,
    },
    statuses: {
      query: GetJiraStatuses,
      dropPrevious: true,
      args: ({ model, queries }) => {
        const link = shownLink(model, queries.links);
        return link && { jiraProject: link.jiraProject };
      },
    },
    results: {
      query: SearchJira,
      dropPrevious: true,
      args: ({ model, queries }) => {
        const filter = searchOf(model, queries.links);
        return filter && { filter, run: model.searched.run };
      },
    },
    preview: {
      query: GetJiraIssue,
      dropPrevious: true,
      args: ({ model }) => model.previewed ?? undefined,
    },
  },
}).make({
  init: ({ props: { remembered } }) => ({
    project: remembered?.project ?? null,
    assignee: remembered?.assignee ?? "unassigned",
    status: remembered?.status ?? JiraNotDone.make({}),
    text: remembered?.text ?? "",
    searched: { text: remembered?.text ?? "", run: 0 },
    previewed: null,
  }),
  subscriptions: () => [
    Subscription.make(
      "jira-copies",
      liveFeed((client) => client.JiraCopyChanged()).pipe(
        Stream.map(({ jiraProject }) => JiraPanelMessage.ChangedCopy({ jiraProject })),
      ),
    ),
  ],
  update: {
    TypedText: ($, { text }) => $.evolve({ text }),
    Searched: ($, { project, assignee, status }) => {
      const { text, searched } = $.model;
      const next = $.evolve({
        project,
        assignee,
        status,
        searched: { text, run: searched.run + 1 },
      });
      return Predicate.isNull(project)
        ? next
        : next.emit(JiraPanelEvents.Searched({ filter: { project, assignee, status, text } }));
    },
    PreviewedIssue: ($, { key }) => {
      const { previewed } = $.model;
      return previewed?.key === key && AsyncResult.isSuccess($.queries.preview)
        ? $.model
        : $.evolve({ previewed: { key, run: (previewed?.run ?? 0) + 1 } });
    },
    PickedIssues: ($, { keys }) => $.emit(JiraPanelEvents.Picked({ keys })),
    ClickedImport: ($) => $.emit(JiraPanelEvents.Submitted()),
    ClickedCancel: ($) => $.emit(JiraPanelEvents.Cancelled()),
    ClickedLink: ($, { jiraProject }) =>
      $.run(
        LinkJiraProject.make({ projectId: $.props.projectId, jiraProject }).pipe(
          Command.match({
            onSuccess: () => JiraPanelMessage.Linked({ jiraProject }),
            onFailure: failedChange,
          }),
        ),
      ),
    // You just chose to sync it: show it.
    Linked: ($, { jiraProject: project }) => {
      const { assignee, text, searched } = $.model;
      const status = JiraNotDone.make({});
      return $.evolve({ project, status, searched: { text, run: searched.run + 1 } }).emit(
        JiraPanelEvents.Searched({ filter: { project, assignee, status, text } }),
      );
    },
    ClickedUnlink: ($, { jiraProject }) =>
      $.run(
        UnlinkJiraProject.make({ projectId: $.props.projectId, jiraProject }).pipe(
          Command.match({
            onSuccess: () => JiraPanelMessage.ChangedLinks(),
            onFailure: failedChange,
          }),
        ),
      ),
    ClickedSync: ($) =>
      $.run(
        SyncJiraCopies.make({ projectId: $.props.projectId }).pipe(
          Command.match({
            onSuccess: () => JiraPanelMessage.ChangedLinks(),
            onFailure: (message) =>
              JiraPanelMessage.FailedLinks({ message: `Couldn't refresh Jira links: ${message}` }),
          }),
        ),
      ),
    ClickedRetry: ($) => $.run(RefreshJira.make({ projectId: $.props.projectId, shown: null })),
    ChangedCopy: ($, { jiraProject }) => {
      const { projectId } = $.props;
      if (!linksOf($.queries.links).some((l) => l.jiraProject === jiraProject)) return $.model;
      const isShown = shownLink($.model, $.queries.links)?.jiraProject === jiraProject;
      return $.run(RefreshJira.make({ projectId, shown: isShown ? jiraProject : null }));
    },
    ChangedLinks: ($) => $.model,
    FailedLinks: ($, { message }) => $.emit(JiraPanelEvents.Failed({ message })),
  },
  view: (h, model) => {
    const { picked, importing, note } = h.props;
    const { links, projects, statuses, results, preview } = h.queries;
    const imported = new Set(h.props.imported);
    const link = shownLink(model, links);
    const filter = {
      project: link?.jiraProject ?? model.project,
      assignee: model.assignee,
      status: searchOf(model, links)?.status ?? model.status,
    };
    const search = (change: Partial<typeof filter>) =>
      JiraPanelMessage.Searched({ ...filter, ...change });
    const pick = (key: JiraKey) =>
      JiraPanelMessage.PickedIssues({
        keys: picked.includes(key) ? picked.filter((k) => k !== key) : [...picked, key],
      });
    const says = (text: string) =>
      h.p.attr("role", "status").class("flush muted text-sm").children(text);
    const fails = (text: string) => h.p.attr("role", "alert").class("jira-error").children(text);
    const linkButton = () => Button(h).class("btn-link");

    /** Segmented native radios: one tab stop, arrow keys move, the group has a name. */
    const choice = <A extends string>(
      legend: string,
      name: string,
      value: A,
      options: ReadonlyArray<readonly [A, string]>,
      onPick: (value: A) => typeof JiraPanelMessage.Type,
    ) =>
      h.fieldset.class("stack gap-4 jira-choice").children(
        h.legend.class("eyebrow").children(legend),
        h.div.class("box jira-segments").children(
          options.map(([option, label]) =>
            h.label
              .key(option)
              .class("jira-segment", option === value && "jira-segment-on")
              .children(
                h.input
                  .attr("type", "radio")
                  .attr("name", name)
                  .class("visually-hidden")
                  .checked(option === value)
                  .on("change", () => onPick(option)),
                label,
              ),
          ),
        ),
      );

    /** The shown project's own statuses as chips; "Not done" or "Any" until they load. */
    const statusFilter = () => {
      const known = Option.getOrElse(AsyncResult.value(statuses), () => []);
      if (Predicate.isUndefined(link) || known.length === 0) {
        return h.div.class("stack gap-4 jira-field").children(
          choice(
            "Status",
            "jira-status",
            filter.status._tag === "Any" ? "Any" : "NotDone",
            [
              ["NotDone", "Not done"],
              ["Any", "Any"],
            ],
            (tag) =>
              search({ status: tag === "Any" ? JiraAnyStatus.make({}) : JiraNotDone.make({}) }),
          ),
          AsyncResult.isInitial(statuses) &&
            statuses.waiting &&
            h.span.class("flush muted text-sm").children(`Loading ${link?.jiraProject} statuses…`),
          AsyncResult.isFailure(statuses) &&
            h.span
              .class("flush muted text-sm")
              .children(`Couldn't load statuses: ${failureOf(statuses)}`),
        );
      }
      const ticked = tickedStatuses(filter.status, known);
      return h.fieldset.class("stack gap-4 jira-choice jira-statuses").children(
        h.legend.class("eyebrow").children(`Status in ${link.jiraProject}`),
        h.div.class("row wrap gap-6").children(
          known.map(({ name, category }) =>
            h.label
              .key(name)
              .class(
                "jira-status-chip",
                `jira-cat-${category}`,
                ticked.includes(name) && "jira-status-on",
              )
              .children(
                h.input
                  .attr("type", "checkbox")
                  .class("visually-hidden")
                  .checked(ticked.includes(name))
                  .on("change", () => search({ status: toggleStatus(filter.status, known, name) })),
                name,
              ),
          ),
          linkButton()
            .disabled(filter.status._tag === "NotDone")
            .on("click", search({ status: JiraNotDone.make({}) }))
            .children("Not done"),
          linkButton()
            .disabled(filter.status._tag === "Any")
            .on("click", search({ status: JiraAnyStatus.make({}) }))
            .children("All"),
        ),
      );
    };

    // Each of these answers with the whole link list; one at a time keeps an
    // older answer from landing after a newer one.
    const changingLinks =
      h.isRunning(LinkJiraProject) || h.isRunning(UnlinkJiraProject) || h.isRunning(SyncJiraCopies);

    /** How fresh the shown project's copy is, and the buttons to refresh or unlink it. */
    const syncLine = ({ jiraProject, copy }: JiraLink) => {
      const line = (text: string, refresh?: string) =>
        h.p
          .attr("aria-label", "Sync")
          .class("row wrap jira-sync")
          .children(
            h.span.children(text),
            refresh &&
              linkButton()
                .disabled(changingLinks)
                .on("click", JiraPanelMessage.ClickedSync())
                .children(h.isRunning(SyncJiraCopies) ? "Syncing…" : refresh),
            linkButton()
              .disabled(changingLinks)
              .on("click", JiraPanelMessage.ClickedUnlink({ jiraProject }))
              .children("Unlink"),
          );
      return Match.value(copy).pipe(
        Match.tagsExhaustive({
          Waiting: () => line(`${jiraProject} will be copied here for instant search.`),
          Copying: () =>
            line(
              `Copying ${jiraProject} to this machine. The first sync takes about 30s; until then searches ask Jira directly.`,
            ),
          CopyFailed: ({ message }) => line(`Couldn't copy ${jiraProject}: ${message}`, "Retry"),
          Ready: ({ syncedAt, issueCount, refreshing, lastError }) =>
            line(
              [
                refreshing ? `Syncing ${jiraProject}…` : `${jiraProject} synced ${clock(syncedAt)}`,
                `${issueCount} items`,
                Predicate.isNull(lastError) ? null : `last sync failed: ${lastError}`,
              ]
                .filter(Predicate.isNotNull)
                .join(" · "),
              "Refresh",
            ),
        }),
      );
    };

    /**
     * Searching happens in synced projects only: the picker lists those, and every
     * other Jira project waits in "Sync another project".
     */
    const projectPicker = () => {
      const { recent, all } = Option.getOrElse(AsyncResult.value(projects), () => ({
        recent: [],
        all: [],
      }));
      const names = new Map<string, string>(all.map((p) => [p.key, `${p.name} (${p.key})`]));
      const label = (key: string) => names.get(key) ?? key;
      const synced = linksOf(links).map((l) => l.jiraProject);
      const listed = new Set<string>(synced);
      /** Each project is offered once, in the first group that has it. */
      const group = (title: string, options: ReadonlyArray<readonly [string, string]>) => {
        const unlisted = options.filter(([key]) => !listed.has(key));
        unlisted.forEach(([key]) => listed.add(key));
        return (
          unlisted.length > 0 &&
          h.optgroup
            .attr("label", title)
            .children(
              unlisted.map(([key, text]) => h.option.key(key).attr("value", key).children(text)),
            )
        );
      };
      const loadingProjects = AsyncResult.isInitial(projects) || projects.waiting;
      const choose = (
        value: string,
        message: (key: JiraProjectKey) => typeof JiraPanelMessage.Type,
      ) => Option.getOrUndefined(Option.map(decodeJiraProjectKey(value), message));
      return h.div.class("jira-projects").children(
        link &&
          h.div.class("stack gap-4 jira-field").children(
            h.label.class("eyebrow").attr("for", "jira-project").children("Jira project"),
            h.select
              .id("jira-project")
              .class("jira-select")
              .value(link.jiraProject)
              .on("change", ({ value }) =>
                choose(value, (project) =>
                  search(
                    project === link.jiraProject ? {} : { project, status: JiraNotDone.make({}) },
                  ),
                ),
              )
              .children(
                synced.map((key) => h.option.key(key).attr("value", key).children(label(key))),
              ),
            syncLine(link),
          ),
        h.div.class("stack gap-4 jira-field").children(
          h.label.class("eyebrow").attr("for", "jira-link").children("Sync another project"),
          h.select
            .id("jira-link")
            .class("jira-select")
            // Until the links load, linked projects can't be told apart from the rest.
            .disabled(loadingProjects || Option.isNone(AsyncResult.value(links)) || changingLinks)
            .value("")
            .on("change", ({ value }) =>
              choose(value, (jiraProject) => JiraPanelMessage.ClickedLink({ jiraProject })),
            )
            .children(
              h.option
                .attr("value", "")
                .children(
                  h.isRunning(LinkJiraProject)
                    ? "Linking…"
                    : loadingProjects || AsyncResult.isInitial(links)
                      ? "Loading projects…"
                      : "Choose a Jira project…",
                ),
              group(
                "Mentioned in this repository",
                Option.match(AsyncResult.value(links), {
                  onNone: () => [],
                  onSome: (o) =>
                    o.suggestions.map((s) => [
                      s.jiraProject,
                      `${label(s.jiraProject)} · ${s.mentions}×`,
                    ]),
                }),
              ),
              group(
                "Recent in Jira",
                recent.map((p) => [p.key, label(p.key)]),
              ),
              group(
                "All projects",
                all.map((p) => [p.key, label(p.key)]),
              ),
            ),
          AsyncResult.isFailure(projects) &&
            h.p
              .class("flush muted text-sm")
              .children(`Couldn't list projects: ${failureOf(projects)}`),
        ),
      );
    };

    /** Listed items this project has no task for yet: the ones worth picking. */
    const fresh = Option.match(AsyncResult.value(results), {
      onNone: (): ReadonlyArray<JiraKey> => [],
      onSome: ({ issues }) => issues.map((i) => i.key).filter((key) => !imported.has(key)),
    });
    const allFreshPicked = fresh.length > 0 && fresh.every((key) => picked.includes(key));

    const issueRow = (issue: JiraIssue) => {
      const isImported = imported.has(issue.key);
      const isPicked = picked.includes(issue.key);
      const isPreviewed = model.previewed?.key === issue.key;
      return h.li
        .key(issue.key)
        .class(
          "gap-8 jira-row",
          isImported && "jira-row-imported",
          isPicked && "jira-row-picked",
          isPreviewed && "jira-row-previewed",
        )
        .children(
          // Already a task here: nothing to pick, so no checkbox.
          isImported
            ? h.span.class("jira-check-spacer").attr("aria-hidden", "true")
            : h.input
                .attr("type", "checkbox")
                .class("jira-check")
                .attr("aria-label", `Pick ${issue.key}`)
                .checked(isPicked)
                .on("change", () => pick(issue.key)),
          Button(h)
            .class("stack gap-3 jira-row-main")
            .attr("aria-pressed", isPreviewed ? "true" : "false")
            .on("click", JiraPanelMessage.PreviewedIssue({ key: issue.key }))
            .children(
              h.span
                .class("row wrap gap-6")
                .children(
                  h.span.class("jira-key").children(issue.key),
                  h.span.class("chip").children(issue.status),
                  isImported && h.span.class("chip chip-git").children("Added"),
                ),
              h.span.class("jira-summary").children(summaryOf(issue)),
              h.span.class("jira-meta").children(metaOf(issue)),
            ),
        );
    };

    const listing = ({ issues, source, truncated }: JiraSearchResult) =>
      issues.length === 0
        ? says("Nothing matches. Try Anyone or Any status, or fewer words.")
        : h.div
            .class("stack gap-8")
            .children(
              h.p
                .class("jira-source")
                .children(
                  source._tag === "Local"
                    ? `From your copy, synced ${clock(source.syncedAt)}`
                    : "Live from Jira",
                ),
              h.ul
                .attr("aria-label", "Jira work items")
                .class("stack gap-2 plain")
                .children(issues.map(issueRow)),
              truncated &&
                h.p
                  .class("flush muted text-sm")
                  .children(
                    `Showing the newest ${issues.length}. Pick a project or add words to see others.`,
                  ),
            );

    const resultsPane = () => {
      if (Predicate.isNotUndefined(link)) {
        return Option.match(AsyncResult.value(results), {
          onSome: listing,
          onNone: () =>
            AsyncResult.isFailure(results) && !results.waiting
              ? fails(failureOf(results))
              : says("Searching Jira…"),
        });
      }
      if (AsyncResult.isSuccess(links)) {
        return says(
          "Nothing synced yet. Pick a Jira project under “Sync another project” to search its work here.",
        );
      }
      return AsyncResult.isInitial(links) || links.waiting
        ? says("Loading synced projects…")
        : fails(`Couldn't load synced projects: ${failureOf(links)} `).children(
            linkButton().on("click", JiraPanelMessage.ClickedRetry()).children("Retry"),
          );
    };

    const previewPane = () => {
      const key = model.previewed?.key;
      if (Predicate.isUndefined(key)) {
        return h.p
          .class("flush muted text-sm jira-preview-empty")
          .children("Click a work item to read it here.");
      }
      if (AsyncResult.isFailure(preview)) return fails(`Can't open ${key}: ${failureOf(preview)}`);
      if (AsyncResult.isInitial(preview)) return says(`Loading ${key}…`);
      const issue = preview.value;
      const isPicked = picked.includes(issue.key);
      return h.article.class("stack gap-10 jira-preview-body").children(
        h.div
          .class("row wrap gap-6")
          .children(
            h.span.class("jira-key").children(issue.key),
            h.span.class("chip").children(issue.status),
            Predicate.isNotNull(issue.url) &&
              h.a
                .class("jira-open")
                .attr("href", issue.url)
                .attr("target", "_blank")
                .attr("rel", "noreferrer")
                .children("Open in Jira ↗"),
          ),
        h.h3.class("jira-preview-title").children(summaryOf(issue)),
        h.p.class("jira-meta").children(metaOf(issue)),
        imported.has(issue.key)
          ? h.p.class("flush muted text-sm").children("Already a task in this project.")
          : Button(h)
              .class("btn btn-sm", !isPicked && "btn-primary")
              .on("click", pick(issue.key))
              .children(isPicked ? "Unpick" : "Pick this one"),
        h.div
          .class("jira-desc")
          .children(issue.description.length > 0 ? issue.description : "No description in Jira."),
      );
    };

    return h.div.class("contents").children(
      h.form
        .attr("role", "search")
        .attr("aria-label", "Search Jira")
        .class("wrap jira-filters")
        .on("submit", search({}))
        .children(
          projectPicker(),
          choice(
            "Assigned to",
            "jira-assignee",
            model.assignee,
            [
              ["unassigned", "Nobody"],
              ["mine", "Me"],
              ["anyone", "Anyone"],
            ],
            (assignee) => search({ assignee }),
          ),
          statusFilter(),
          h.div.class("stack gap-4 jira-field jira-field-grow").children(
            h.label.class("eyebrow").attr("for", "jira-text").children("Find"),
            h.div.class("gap-6 jira-search-row").children(
              h.input
                .id("jira-text")
                .attr("type", "search")
                .attr("placeholder", "Words, or a key like ABC-123")
                .attr("autocomplete", "off")
                .value(model.text)
                .on("input", ({ value }) => JiraPanelMessage.TypedText({ text: value })),
              h.button
                .attr("type", "submit")
                .class("btn btn-sm btn-primary")
                .disabled(Predicate.isUndefined(link))
                .children("Search"),
            ),
          ),
        ),
      h.div
        .class("jira-body")
        .children(
          h.section
            .attr("aria-label", "Results")
            .class("jira-results-pane")
            .children(resultsPane()),
          h.section.attr("aria-label", "Preview").class("jira-preview").children(previewPane()),
        ),
      h.footer.class("split gap-12 jira-dialog-foot").children(
        h.div.class("row gap-10 grow").children(
          note?._tag === "Failed" && fails(`Import failed: ${note.message}`),
          note?._tag === "Skipped" && says(`Already in this project: ${note.keys.join(", ")}`),
          picked.length === 0
            ? h.span.class("flush muted text-sm").children("Nothing picked yet")
            : h.ul
                .attr("aria-label", "Picked")
                .class("wrap gap-4 plain jira-picks")
                .children(
                  picked.map((key) =>
                    h.li
                      .key(key)
                      .class("gap-2 jira-pick-chip")
                      .children(
                        key,
                        Button(h)
                          .class("jira-unpick")
                          .attr("aria-label", `Unpick ${key}`)
                          .on("click", pick(key))
                          .children("×"),
                      ),
                  ),
                ),
          Button(h)
            .class("btn btn-sm")
            .disabled(fresh.length === 0)
            // Picks from other searches stay; this adds or removes the ones listed now.
            .on(
              "click",
              JiraPanelMessage.PickedIssues({
                keys: allFreshPicked
                  ? picked.filter((key) => !fresh.includes(key))
                  : [...picked, ...fresh.filter((key) => !picked.includes(key))],
              }),
            )
            .children(allFreshPicked ? "Unpick listed" : "Pick all listed"),
        ),
        h.div.class("row wrap gap-8").children(
          Button(h).class("btn").on("click", JiraPanelMessage.ClickedCancel()).children("Cancel"),
          Button(h)
            .class("btn btn-primary")
            .disabled(picked.length === 0 || importing)
            .on("click", JiraPanelMessage.ClickedImport())
            .children(importLabel(picked.length, importing)),
        ),
      ),
    );
  },
});
