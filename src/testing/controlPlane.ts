import { Effect, Option, Schema } from "effect";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { type Locator, Story } from "effect/ui/testing";
import { ClaudeModel, NonBlankString, SessionId } from "../harness/schema.ts";
import { STARTER_ROLES } from "../orchestrator/roles.ts";
import {
  BotConfig,
  type BotId,
  ChatSession,
  ChatSessionId,
  LocalTaskSource,
  ProjectConfig,
  TaskDone,
  TaskId,
  TaskRecord,
  TaskRunning,
  UserActor,
  WorkTask,
  WorkTaskDispatchedActivity,
  WorkTaskId,
} from "../orchestrator/schema.ts";
import { ControlPlaneLogic, ControlPlaneMessage, LoadSnapshot } from "../ui/ControlPlaneLogic.ts";
import { AppRoute } from "../ui/routes.ts";
import { ControlPlaneWeb } from "../ui/web/ControlPlaneWeb.ts";

export const projectOf = Schema.decodeUnknownSync(ProjectConfig);
export const botOf = Schema.decodeUnknownSync(BotConfig);
export const text = (value: string) => NonBlankString.make(value);

export const mainProject = projectOf({
  id: "proj-main",
  name: "clankerscode",
  cwd: "/tmp/project",
});
export const claudeBot = botOf({
  id: "bot-claude",
  projectId: mainProject.id,
  name: "Claude Bot",
  target: { _tag: "Claude", model: "claude-sonnet-5-6" },
  role: { _tag: "Own", mode: "default", workerSetup: "slim" },
});
export const geminiBot = botOf({
  id: "bot-gemini",
  projectId: mainProject.id,
  name: "Gemini Bot",
  target: { _tag: "Gemini", model: "gemini-4-neon" },
  role: { _tag: "Own", mode: "plan", workerSetup: "slim" },
});

/** A one-off chat that has talked to Claude, unless `over` says otherwise. */
export const chatOf = (id: string, title: string, over: Partial<ChatSession> = {}) =>
  ChatSession.make({
    id: ChatSessionId.make(id),
    projectId: mainProject.id,
    owner: { _tag: "OneOff", title: text(title) },
    target: {
      _tag: "Claude",
      model: ClaudeModel.make("claude-sonnet-5-6"),
      sessionId: SessionId.make(`h-${id}`),
    },
    cwd: mainProject.cwd,
    mode: "default",
    setup: "full",
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  });

export const runOf = (
  id: string,
  owner: BotId | TaskRecord["owner"],
  state: TaskRecord["state"],
  over: Partial<TaskRecord> = {},
) =>
  TaskRecord.make({
    id: TaskId.make(id),
    owner: typeof owner === "string" ? { _tag: "Bot", botId: owner } : owner,
    state,
    ...over,
  });
export const running = (prompt = "Work") => TaskRunning.make({ prompt: text(prompt) });
export const done = (output = "Done!", prompt = "Work") =>
  TaskDone.make({
    prompt: text(prompt),
    output,
    answerStart: 0,
    sessionId: SessionId.make("s-1"),
  });

export const workTaskOf = (id: string, title: string, over: Partial<WorkTask> = {}) =>
  WorkTask.make({
    id: WorkTaskId.make(id),
    projectId: mainProject.id,
    title: text(title),
    description: "",
    status: "todo",
    source: LocalTaskSource.make({}),
    details: "",
    activity: [],
    updatedAt: 1,
    ...over,
  });
export const dispatchedTo = (botId: BotId, runId: string, at = 1) =>
  WorkTaskDispatchedActivity.make({
    at,
    actor: UserActor.make({}),
    botId,
    runId: TaskId.make(runId),
  });

type Snapshot = Omit<Extract<typeof ControlPlaneMessage.Type, { _tag: "LoadedSnapshot" }>, "_tag">;
const loaded = (over: Partial<Snapshot>) =>
  ControlPlaneMessage.LoadedSnapshot({
    projects: [mainProject],
    roles: STARTER_ROLES,
    bots: [claudeBot],
    chatSessions: [],
    workTasks: [],
    tasks: [],
    ...over,
  });

const isNavigation = Schema.is(Schema.Struct({ route: AppRoute }));
/** The message a pending navigation brings, through its URL as in the browser. */
const arrival = (pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }>) => {
  const target = pending.map(({ command }) => command.args).find(isNavigation);
  if (!target) throw new Error("No navigation is pending.");
  const route = Option.getOrThrow(AppRoute.parse(AppRoute.print(target.route)));
  return ControlPlaneMessage.ChangedRoute({ route });
};

/** The page's logic with a snapshot loaded; `land` finishes the pending navigation. */
export const openStory = Effect.fnUntraced(function* (
  over: Partial<Snapshot> = {},
  route: AppRoute = AppRoute.Home(),
) {
  const s = yield* Story.make(ControlPlaneLogic, { route });
  s.resolve(LoadSnapshot, loaded(over));
  const land = () => {
    const message = arrival(s.pending);
    return s.resolve(Router.Push, "navigated").subscription("effect/ui/Router", message);
  };
  const visit = (message: typeof ControlPlaneMessage.Type) => {
    s.send(message);
    return land();
  };
  return { s, land, visit };
});

/** The whole page with a snapshot loaded; `visit` clicks something that navigates. */
export const openPage = Effect.fnUntraced(function* (
  over: Partial<Snapshot> = {},
  route: AppRoute = AppRoute.Home(),
) {
  const s = yield* HtmlScene.make(ControlPlaneWeb, { route });
  s.resolve(LoadSnapshot, loaded(over));
  const land = () => {
    const message = arrival(s.pending);
    return s.resolve(Router.Push, "navigated").subscription("effect/ui/Router", message);
  };
  const visit = (locator: Parameters<typeof s.click>[0]) => {
    s.click(locator);
    return land();
  };
  return { s, land, visit };
});

export const button = (name: string | RegExp) => HtmlLocator.role("button", { name });

/** All text under a rendered node. */
export const textWithin = (node: Locator.Node): string =>
  (node.text ?? "") + (node.children ?? []).map(textWithin).join("");
