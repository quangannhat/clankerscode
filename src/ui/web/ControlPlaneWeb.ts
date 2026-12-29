import { Html } from "effect/ui/html";
import {
  botIdsInUse,
  ControlPlaneLogic,
  ControlPlaneMessage,
  type ControlPlaneModel,
  DispatchWorkTask,
  goToRun,
  ImportJiraIssues,
  importedJiraKeys,
  LoadHarnessModels,
  RegisterProject,
  reported,
  type Shown,
  shownIn,
} from "../ControlPlaneLogic.ts";
import { AppRoute } from "../routes.ts";
import { chatView } from "./ChatView.ts";
import { CreateDialog } from "./CreateDialog.ts";
import { JIRA_DIALOG_ID, JiraPanel } from "./JiraPanel.ts";
import { NewProjectForm } from "./NewProjectForm.ts";
import { Button, DialogFrame, ErrorNote } from "./parts.ts";
import { RolesDialog } from "./RolesDialog.ts";
import { RoutinesPage } from "./RoutinesPage.ts";
import { projectRail, projectSidebar } from "./Sidebar.ts";
import { usagePage, usageWarningBar } from "./UsagePage.ts";
import { needsYouBanner } from "./UserRequestCards.ts";
import { activeRunOf, WorkTaskView } from "./WorkTasks.ts";

type H = Html.H<ControlPlaneMessage>;

const mascot = (h: H) =>
  h.img.class("mascot").attrs({ src: "/assets/clanker-mascot.svg", alt: "" });

const routinesPage = (h: H, model: ControlPlaneModel) =>
  RoutinesPage(h, {
    props: {
      selected: model.routineId,
      error: model.error,
    },
    onEmit: {
      Selected: ({ routineId }) =>
        ControlPlaneMessage.Went({
          route: AppRoute.Routines({ search: { routine: routineId } }),
        }),
      Reported: reported,
    },
  });

const sidebar = (h: H, model: ControlPlaneModel, shown: Shown) => {
  if (model.route._tag === "NewProject") {
    return NewProjectForm(h, {
      props: { creating: h.isRunning(RegisterProject) },
      onEmit: {
        Submitted: ({ project }) => ControlPlaneMessage.SubmittedNewProject({ project }),
        Cancelled: () => ControlPlaneMessage.Went({ route: model.place ?? AppRoute.Home() }),
        Reported: reported,
      },
    });
  }
  return shown.project
    ? projectSidebar(h, model, shown.project, shown)
    : h.div.class("stack gap-12 empty-chat").children(
        mascot(h),
        h.p.children("No projects yet. Pick a folder to start one."),
        Button(h)
          .class("btn btn-primary")
          .on("click", ControlPlaneMessage.Went({ route: AppRoute.NewProject() }))
          .children("New project"),
      );
};

const tasksView = (h: H, model: ControlPlaneModel, { workTask }: Shown) =>
  workTask
    ? WorkTaskView(h, {
        key: workTask.id,
        props: {
          workTask,
          bots: model.bots,
          roles: model.roles,
          activeRun: activeRunOf(workTask, model.tasks)?.id ?? null,
          dispatching: h.isRunning(DispatchWorkTask),
          error: model.error,
        },
        onEmit: {
          Saved: ({ workTask }) => ControlPlaneMessage.WorkTaskSaved({ workTask }),
          OpenedRun: ({ taskId }) => goToRun(model, taskId),
          Reported: reported,
        },
      })
    : h.section
        .attr("aria-label", "Tasks")
        .class("stack task-view")
        .children(
          h.header
            .class("chat-header")
            .children(
              h.div
                .class("split wrap gap-10")
                .children(h.strong.class("chat-title").children("Tasks")),
            ),
          ErrorNote(h, model.error, "error-banner"),
          h.div
            .class("stack gap-12 empty-chat")
            .children(
              mascot(h),
              "Create a task with + Task and hand it to a bot. Review its report here, accept it, or send it back with a comment. Select a task in the sidebar to inspect it.",
            ),
        );

const projectPage = (h: H, model: ControlPlaneModel, shown: Shown) =>
  h.div.class("contents").children(
    h.aside
      .attr("aria-label", "Project")
      .class("sidebar")
      .children(sidebar(h, model, shown)),
    shown.tab === "tasks" ? tasksView(h, model, shown) : chatView(h, model, shown),
  );

/** Find Jira work with filters, read it, pick it, import it as tasks. */
const jiraDialog = (h: H, model: ControlPlaneModel) => {
  const { jiraImport } = model;
  const open = jiraImport._tag === "Open";
  const project = open && model.projects.find((p) => p.id === jiraImport.projectId);
  return DialogFrame(h, {
    key: "jira",
    id: JIRA_DIALOG_ID,
    open,
    title: `Find Jira work${project ? ` for ${project.name}` : ""}`,
    onClose: (outsidePress) => ControlPlaneMessage.ClosedJiraImport({ outsidePress }),
    children: [
      open &&
        JiraPanel(h, {
          key: jiraImport.projectId,
          props: {
            projectId: jiraImport.projectId,
            picked: jiraImport.picked,
            imported: importedJiraKeys(model.workTasks, jiraImport.projectId),
            importing: h.isRunning(ImportJiraIssues),
            note: jiraImport.note,
            remembered: model.jiraFilter,
          },
          onEmit: {
            Searched: ({ filter }) => ControlPlaneMessage.SearchedJira({ filter }),
            Picked: ({ keys }) => ControlPlaneMessage.PickedJiraIssues({ keys }),
            Submitted: () => ControlPlaneMessage.SubmittedJiraImport(),
            Cancelled: () => ControlPlaneMessage.ClosedJiraImport({ outsidePress: false }),
            Failed: ({ message }) => ControlPlaneMessage.CommandFailed({ message }),
          },
        }),
    ],
  });
};

const createDialog = (h: H, model: ControlPlaneModel) => {
  const project = model.projects.find((p) => p.id === model.creatingIn);
  return CreateDialog(h, {
    props: {
      project: project ? { id: project.id, name: project.name } : null,
      roles: model.roles,
      takenBotIds: botIdsInUse(model),
      catalog: model.harnessCatalog,
      refreshingModels: h.isRunning(LoadHarnessModels),
      rolesOpen: model.rolesOpen,
      error: model.error,
    },
    onEmit: {
      BotRegistered: ({ bot }) => ControlPlaneMessage.BotRegistered({ bot }),
      SessionCreated: ({ session }) => ControlPlaneMessage.ChatSessionCreated({ session }),
      Closed: () => ControlPlaneMessage.ClosedCreateDialog(),
      OpenedRoles: () => ControlPlaneMessage.OpenedRoles(),
      RefreshedModels: () => ControlPlaneMessage.RequestedRefreshModels(),
      Reported: reported,
    },
  });
};

const rolesDialog = (h: H, model: ControlPlaneModel) =>
  RolesDialog(h, {
    props: { open: model.rolesOpen, roles: model.roles, bots: model.bots, error: model.error },
    onEmit: {
      Saved: ({ role }) => ControlPlaneMessage.RoleSaved({ role }),
      Removed: ({ roleId }) => ControlPlaneMessage.RoleDeleted({ roleId }),
      Closed: () => ControlPlaneMessage.ClosedRoles(),
      Reported: reported,
    },
  });

/** The page around every feature: what needs you, the rail, the current area and the dialogs. */
export const ControlPlaneWeb = Html.component(ControlPlaneLogic).make({
  view: (h, model) => {
    const shown = shownIn(model);
    const isUsage = model.route._tag === "Usage";
    return h.div
      .class("stack app-root")
      .children(
        needsYouBanner(h, model),
        !isUsage && usageWarningBar(h, model),
        h.main
          .class("shell")
          .children(
            projectRail(h, model, shown),
            model.route._tag === "Routines"
              ? routinesPage(h, model)
              : isUsage
                ? usagePage(h, model)
                : projectPage(h, model, shown),
          ),
        jiraDialog(h, model),
        createDialog(h, model),
        rolesDialog(h, model),
      );
  },
});
