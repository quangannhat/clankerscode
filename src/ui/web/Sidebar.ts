import { Predicate } from "effect";
import type { Html } from "effect/ui/html";
import { DialogTrigger } from "effect/ui/kit";
import {
  isSavedModelMissing,
  resolveEffectiveThinking,
  usageWarningsOf,
} from "../../harness/controlsSchema.ts";
import type { BotConfig, ChatSession, ProjectConfig, WorkTask } from "../../orchestrator/schema.ts";
import {
  chatTitle,
  ControlPlaneMessage,
  type ControlPlaneModel,
  CreateWorkTask,
  goTo,
  goToProject,
  reported,
  type Shown,
  type SidebarGroup,
  statusOf,
  turnsOf,
} from "../ControlPlaneLogic.ts";
import { AppRoute } from "../routes.ts";
import { badgeOf, thinkingChip } from "./ChatView.ts";
import { clankerAvatar } from "./ClankerAvatar.ts";
import { CREATE_DIALOG_ID } from "./CreateDialog.ts";
import { botAvatar, Button, pathText, TabBar } from "./parts.ts";
import { JIRA_DIALOG_ID } from "./JiraPanel.ts";
import { ROLES_DIALOG_ID } from "./RolesDialog.ts";
import { NewTaskForm, sourceLabel, statusBadge } from "./WorkTasks.ts";

type H = Html.H<ControlPlaneMessage>;

/** Up to two letters for a project tile: "clankers-code" → "CC". */
const initialsOf = (name: string): string => {
  const [first = "", second] = name.split(/[\s\-_.]+/).filter((w) => w.length > 0);
  return (second ? `${first.slice(0, 1)}${second.slice(0, 1)}` : name.slice(0, 2)).toUpperCase();
};
const hueOf = (id: string): number =>
  [...id].reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) % 360, 7);

/** The pages and projects, down the left edge. */
export const projectRail = (h: H, model: ControlPlaneModel, shown: Shown) => {
  const { route } = model;
  const went = (to: AppRoute) => ControlPlaneMessage.Went({ route: to });
  const warnings = usageWarningsOf(model.harnessUsage);
  const adding = route._tag === "NewProject";
  const tile = (label: string, title: string, current: boolean, cls?: string) =>
    Button(h)
      .attr("aria-label", label)
      .attr("title", title)
      .attr("aria-current", current ? "true" : undefined)
      .class("rail-tile", cls, current && "rail-tile-active");
  const pulse = (tone: string) =>
    h.span.class(`rail-pulse rail-pulse-${tone}`).attr("aria-hidden", "true");

  const projectTile = (project: ProjectConfig) => {
    const states = model.tasks.flatMap(({ owner, state }) => {
      const home =
        owner._tag === "Bot"
          ? model.bots.find((b) => b.id === owner.botId)
          : model.chatSessions.find((s) => s.id === owner.chatSessionId);
      return home?.projectId === project.id ? [state._tag] : [];
    });
    const needsYou = states.includes("WaitingApproval");
    const working = states.includes("Running");
    const note = needsYou ? ", needs you" : working ? ", bots working" : "";
    const isCurrent =
      project.id === shown.project?.id && !["Routines", "Usage", "NewProject"].includes(route._tag);
    return tile(`${project.name}${note}`, `${project.name}\n${project.cwd}`, isCurrent)
      .key(project.id)
      .attr("style", `--tile-hue: ${hueOf(project.id)}`)
      .on("click", goToProject(model, project.id))
      .children(
        initialsOf(project.name),
        (needsYou || working) && pulse(needsYou ? "warn" : "info"),
      );
  };

  return h.nav
    .attr("aria-label", "Projects")
    .class("stack gap-8 project-rail")
    .children(
      h.img.class("rail-logo").attrs({ src: "/assets/favicon.svg", alt: "clankerscode" }),
      tile(
        "Routines",
        "Scheduled routines (local/routines/*.ts)",
        route._tag === "Routines",
        "rail-routines",
      )
        .on("click", went(AppRoute.Routines({ search: { routine: model.routineId ?? undefined } })))
        .children("⏱"),
      tile("Usage & limits", "Subscription usage & limits", route._tag === "Usage", "rail-usage")
        .on("click", went(AppRoute.Usage()))
        .children(
          "◔",
          warnings.length > 0 && pulse(warnings.some((w) => w.window.limitHit) ? "danger" : "warn"),
        ),
      h.span.class("rail-divider").attr("aria-hidden", "true"),
      model.projects.map(projectTile),
      Button(h)
        .attr("aria-label", adding ? "Close new project form" : "+ Project")
        .attr("aria-expanded", adding ? "true" : "false")
        .attr("title", "New project")
        .class("rail-tile rail-add", adding && "rail-tile-active")
        .on("click", went(adding ? (model.place ?? AppRoute.Home()) : AppRoute.NewProject()))
        .children(adding ? "×" : "+"),
      // Roles serve every project, so they sit with the projects, not inside one.
      DialogTrigger(h, {
        element: h.button
          .attr("aria-label", "Roles")
          .attr("title", "Roles, shared by every project")
          .class("rail-tile rail-roles"),
        props: { open: model.rolesOpen, popupId: ROLES_DIALOG_ID },
        onPress: ControlPlaneMessage.OpenedRoles(),
      }).children(
        clankerAvatar(h, {
          seed: "roles",
          gear: { hat: "crown", face: "monocle", prop: "none", back: "none" },
          size: "sm",
        }),
      ),
    );
};

/** A bot's card, kept small: avatar, name, status, role and model. */
const botCard =
  (h: H, model: ControlPlaneModel, selected: BotConfig | undefined) => (bot: BotConfig) => {
    const { role, target } = bot;
    const status = statusOf(turnsOf(model.tasks, bot));
    const badge = badgeOf(status);
    const { effective } = resolveEffectiveThinking(model.harnessCatalog, target);
    // The card is one button named by its aria-label; its details become the description.
    const descId = (part: string) => `bot-card-${bot.id}-${part}`;
    return Button(h)
      .key(bot.id)
      .attr("aria-label", `${bot.name} (${target._tag})`)
      .attr("aria-pressed", bot.id === selected?.id ? "true" : "false")
      .attr("aria-describedby", `${descId("meta")} ${descId("status")}`)
      .class(
        "row bot-card",
        `bot-card-${status.mood}`,
        bot.id === selected?.id && "bot-card-active",
      )
      .on("click", goTo(model, bot.projectId, { bot: bot.id, chat: undefined }))
      .children(
        botAvatar(h, model, bot.id, { mood: status.mood, size: "md" }),
        h.div.class("stack bot-card-title").children(
          h.span.class("clip bot-name").children(bot.name),
          h.span
            .id(descId("meta"))
            .class("gap-6 bot-card-meta")
            .children(
              // Only a shared role is worth naming; a bot with its own settings shows none.
              role._tag === "Shared" &&
                h.span
                  .class("eyebrow bot-role")
                  .children(
                    model.roles.find((r) => r.id === role.roleId)?.shortName ?? "Missing role",
                  ),
              h.span
                .class("bot-card-model")
                .children(
                  target.model,
                  effective && ` · ${effective}`,
                  isSavedModelMissing(model.harnessCatalog, target) && " (not offered)",
                ),
            ),
        ),
        h.span.id(descId("status")).class(badge.cls).children(badge.text),
      );
  };

const chatCard =
  (h: H, model: ControlPlaneModel, selected: ChatSession | undefined) => (chat: ChatSession) => {
    const { target, mode } = chat;
    const badge = badgeOf(statusOf(turnsOf(model.tasks, chat)));
    return Button(h)
      .key(chat.id)
      .attr("aria-label", `${chatTitle(chat)} (one-off ${target._tag})`)
      .attr("aria-pressed", chat.id === selected?.id ? "true" : "false")
      .class("stack gap-3 bot-item", chat.id === selected?.id && "bot-item-active")
      .on("click", goTo(model, chat.projectId, { chat: chat.id, bot: undefined, tab: "sessions" }))
      .children(
        h.div
          .class("split gap-6")
          .children(
            h.span.class("clip bot-name").children(chatTitle(chat)),
            h.span.class(badge.cls).children(badge.text),
          ),
        h.div
          .class("wrap gap-4")
          .children(
            h.span.class("chip").children("one-off"),
            chat.forkedFrom && h.span.class("chip chip-fork").children("fork"),
            h.span.class("chip").children(target.model),
            thinkingChip(h, model, target),
            isSavedModelMissing(model.harnessCatalog, target) &&
              h.span.class("badge badge-warn").children("not offered"),
            mode === "plan" &&
              (target._tag === "OpenCode"
                ? h.span.class("chip").children("plan")
                : h.span.class("chip chip-readonly").children("read-only")),
            mode === "auto" && h.span.class("chip").children("auto"),
          ),
      );
  };

const workTaskItem =
  (h: H, model: ControlPlaneModel, selected: WorkTask | undefined) => (workTask: WorkTask) => {
    const { id, title, status, assignedBotId } = workTask;
    const source = sourceLabel(workTask.source);
    return Button(h)
      .key(id)
      .attr("aria-pressed", id === selected?.id ? "true" : "false")
      .class("stack gap-3 bot-item", id === selected?.id && "bot-item-active")
      .on("click", goTo(model, workTask.projectId, { tab: "tasks", task: id }))
      .children(
        h.div
          .class("split gap-6")
          .children(h.span.class("clip bot-name").children(title), statusBadge(h, status)),
        (Predicate.isNotUndefined(assignedBotId) || source) &&
          h.div
            .class("mono muted text-xs bot-meta-assignee")
            .children(
              assignedBotId && botAvatar(h, model, assignedBotId, { size: "sm" }),
              assignedBotId &&
                (model.bots.find((b) => b.id === assignedBotId)?.name ?? assignedBotId),
              source && h.span.class("chip").children(source),
            ),
      );
  };

/** The selected project: its name and folder once, then its bots or tasks. */
export const projectSidebar = (
  h: H,
  model: ControlPlaneModel,
  project: ProjectConfig,
  shown: Shown,
) => {
  const { bots, chats, workTasks, tab } = shown;
  const addingTask = model.addingTaskIn === project.id;

  const group = (
    id: SidebarGroup,
    label: string,
    items: ReadonlyArray<ReturnType<ReturnType<typeof botCard>>>,
  ) => {
    if (items.length === 0) return null;
    const collapsed = model.collapsedSidebarGroups.includes(id);
    return h.section
      .class("stack gap-6 sidebar-group")
      .attr("aria-label", label)
      .children(
        Button(h)
          .class("split sidebar-group-head")
          .attr("aria-expanded", collapsed ? "false" : "true")
          .on("click", ControlPlaneMessage.ToggledSidebarGroup({ group: id }))
          .children(
            h.span.class("gap-5 sidebar-group-label").children(
              h.span
                .class("sidebar-group-chevron")
                .attr("aria-hidden", "true")
                .children(collapsed ? "▸" : "▾"),
              h.span.class("sidebar-group-title").children(label),
            ),
            h.span.class("sidebar-group-count").children(String(items.length)),
          ),
        !collapsed && h.div.class("stack gap-6").children(items),
      );
  };

  const sessions = () => [
    bots.length === 0 &&
      chats.length === 0 &&
      h.p.class("project-empty").children("No bots or chats yet"),
    group("bots", "Bots", bots.map(botCard(h, model, shown.bot))),
    group("one_off", "One-off", [...chats].reverse().map(chatCard(h, model, shown.chat))),
  ];
  const tasks = () => [
    addingTask &&
      NewTaskForm(h, {
        key: project.id,
        props: {
          projectId: project.id,
          projectName: project.name,
          bots,
          creating: h.isRunning(CreateWorkTask),
        },
        onEmit: {
          Submitted: (task) => ControlPlaneMessage.SubmittedNewWorkTask(task),
          Cancelled: () => ControlPlaneMessage.ToggledNewWorkTaskForm({ projectId: project.id }),
          Reported: reported,
        },
      }),
    workTasks.length === 0 && !addingTask && h.p.class("project-empty").children("No tasks yet"),
    ...[...workTasks].reverse().map(workTaskItem(h, model, shown.workTask)),
  ];

  return h.div.class("stack project-pane").children(
    h.header
      .class("stack gap-2 project-head")
      .children(
        h.h2.class("project-title").children(project.name),
        h.span.class("project-path").attr("title", project.cwd).children(pathText(project.cwd)),
      ),
    h.div.class("split gap-6 sidebar-header").children(
      TabBar(h, {
        key: "sidebar",
        value: tab,
        tabs: [
          ["sessions", `Bots (${bots.length})`],
          ["tasks", `Tasks (${workTasks.length})`],
        ],
        onSelect: (picked) => goTo(model, project.id, { tab: picked }),
      }),
      tab === "sessions" &&
        DialogTrigger(h, {
          element: h.button.class("btn btn-sm").attr("aria-label", `+ New in ${project.name}`),
          props: { open: Predicate.isNotNull(model.creatingIn), popupId: CREATE_DIALOG_ID },
          onPress: ControlPlaneMessage.OpenedCreateDialog({ projectId: project.id }),
        }).children("+ New"),
      tab === "tasks" &&
        Button(h)
          .class("btn btn-sm")
          .attr(
            "aria-label",
            addingTask ? `Close new task form for ${project.name}` : `+ Task in ${project.name}`,
          )
          .attr("aria-expanded", addingTask ? "true" : "false")
          .on("click", ControlPlaneMessage.ToggledNewWorkTaskForm({ projectId: project.id }))
          .children(addingTask ? "×" : "+ Task"),
      tab === "tasks" &&
        DialogTrigger(h, {
          element: h.button
            .class("btn btn-sm")
            .attr("aria-label", `Find Jira work for ${project.name}`),
          props: {
            open: model.jiraImport._tag === "Open" && model.jiraImport.projectId === project.id,
            popupId: JIRA_DIALOG_ID,
          },
          onPress: ControlPlaneMessage.OpenedJiraImport({ projectId: project.id }),
        }).children("Jira"),
    ),
    h.div.class("stack gap-10 sidebar-list").children(tab === "sessions" ? sessions() : tasks()),
  );
};
