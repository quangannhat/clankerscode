const states = new Map([
  ["Todo", "To do"],
  ["InProgress", "In progress"],
  ["InReview", "In review"],
  ["Blocked", "Blocked"],
  ["Done", "Done"],
]);

const byId = (id) => document.getElementById(id);
const board = byId("board");
const search = byId("search");
const createDialog = byId("create-dialog");
const taskDialog = byId("task-dialog");
const report = byId("report-form");
const dispatch = byId("dispatch-form");
const settle = byId("settle-form");
const failure = byId("failure-field");
const formatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

let tasks = [];
let selectedId;
let submittingTask = false;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function displayError(target, message) {
  target.textContent = message ?? "";
  target.hidden = !message;
}

async function request(path, body) {
  const options = body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Request failed.");
  return data;
}

function card(task) {
  const button = element("button", "card");
  button.type = "button";
  button.dataset.task = task.id;
  button.addEventListener("click", () => openTask(task.id));
  button.append(element("span", "task-id", task.id), element("span", "card-title", task.title));
  if (task.description) button.append(element("span", "card-description", task.description));
  const bot = task.assigned_bot_id?.value;
  if (bot) {
    const assignee = element("span", "assignee");
    const mark = element("span", "assignee-mark", bot.slice(0, 1).toUpperCase());
    mark.setAttribute("aria-hidden", "true");
    assignee.append(mark, element("span", null, bot));
    button.append(assignee);
  }
  return button;
}

function renderBoard() {
  const term = search.value.trim().toLowerCase();
  const visible = tasks.filter((task) =>
    [task.id, task.title, task.description, task.assigned_bot_id?.value].some(
      (value) => value?.toLowerCase().includes(term),
    ),
  );
  const completed = tasks.filter((task) => task.status === "Done").length;
  byId("completion").max = Math.max(tasks.length, 1);
  byId("completion").value = completed;
  byId("progress-count").textContent = completed + " / " + tasks.length;
  byId("task-count").textContent = term ? visible.length + " of " + tasks.length : tasks.length;
  board.replaceChildren();
  for (const [key, label] of states) {
    const lane = element("section", "lane " + key);
    const header = element("div", "lane-heading");
    const dot = element("span", "dot");
    dot.setAttribute("aria-hidden", "true");
    const members = visible.filter((task) => task.status === key);
    header.append(dot, element("h3", null, label), element("span", "lane-count", members.length));
    lane.append(header);
    const cards = element("div", "cards");
    for (const task of members) cards.append(card(task));
    if (!members.length) cards.append(element("div", "empty", term ? "No matches" : "No tasks"));
    lane.append(cards);
    board.append(lane);
  }
}

function describeActivity(item) {
  const [kind, wrapped] = Object.entries(item)[0];
  const entry = wrapped[0];
  switch (kind) {
    case "Created":
      return [entry.at, "Task created"];
    case "Dispatched":
      return [entry.at, "Dispatched to " + entry.bot_id.value + " · " + entry.run_id.value];
    case "StatusChanged":
      return [entry.at, states.get(entry.from_status) + " → " + states.get(entry.to_status)];
    case "Note":
      return [entry.at, entry.text];
    default:
      return [entry.at, kind];
  }
}

function showTask(task) {
  byId("detail-id").textContent = task.id;
  byId("detail-title").textContent = task.title;
  byId("detail-description").textContent = task.description;
  byId("detail-description").hidden = !task.description;
  report.elements.status.value = task.status;
  report.elements.details.value = task.details;
  report.elements.note.value = "";
  dispatch.elements.bot.value = task.assigned_bot_id?.value ?? "";
  settle.reset();
  updateFailure();
  const lastDispatch = task.activity.findLast((item) => item.Dispatched);
  settle.hidden = task.status !== "InProgress" || !lastDispatch;
  settle.dataset.run = lastDispatch?.Dispatched[0].run_id.value ?? "";

  byId("activity").replaceChildren(...task.activity.toReversed().map((item) => {
    const [at, description] = describeActivity(item);
    const date = new Date(at);
    const entry = element("li", null, description);
    const time = element("time", null, formatter.format(date));
    time.dateTime = date.toISOString();
    entry.append(time);
    return entry;
  }));
}

function openTask(id) {
  const task = tasks.find((item) => item.id === id);
  if (!task) return;
  selectedId = id;
  displayError(byId("detail-error"));
  showTask(task);
  taskDialog.showModal();
}

function updateFailure() {
  failure.hidden = settle.elements.outcome.value !== "Failed";
  settle.elements.error.required = !failure.hidden;
}

function setBusy(form, busy) {
  for (const control of form.querySelectorAll("button, input, select, textarea")) {
    control.disabled = busy;
  }
}

async function updateTask(action, fields, message) {
  if (submittingTask) return;
  submittingTask = true;
  const id = selectedId;
  const forms = [report, dispatch, settle];
  for (const form of forms) setBusy(form, true);
  displayError(byId("detail-error"));
  try {
    const { task, summary } = await request("/api/tasks/" + id + "/" + action, fields);
    tasks = tasks.map((item) => item.id === id ? task : item);
    renderBoard();
    if (taskDialog.open && selectedId === id) showTask(task);
    byId("announcement").textContent = summary ?? message;
  } catch (error) {
    if (taskDialog.open && selectedId === id) displayError(byId("detail-error"), error.message);
  } finally {
    for (const form of forms) setBusy(form, false);
    submittingTask = false;
  }
}

for (const [value, label] of states) {
  report.elements.status.add(new Option(label, value));
}

report.addEventListener("submit", (event) => {
  event.preventDefault();
  void updateTask("report", Object.fromEntries(new FormData(report)), "Report saved.");
});

dispatch.addEventListener("submit", (event) => {
  event.preventDefault();
  void updateTask("dispatch", Object.fromEntries(new FormData(dispatch)), "Task dispatched.");
});

settle.addEventListener("submit", (event) => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(settle));
  void updateTask("settle", { ...fields, run: settle.dataset.run }, "Run outcome recorded.");
});
settle.elements.outcome.addEventListener("change", updateFailure);

const createForm = byId("create-form");
const createError = createForm.querySelector(".error");
byId("new-task").addEventListener("click", () => {
  createForm.reset();
  displayError(createError);
  createDialog.showModal();
});
createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(createForm));
  displayError(createError);
  setBusy(createForm, true);
  try {
    const { task } = await request("/api/tasks", fields);
    tasks.push(task);
    search.value = "";
    renderBoard();
    createDialog.close();
    byId("announcement").textContent = "Task created.";
    board.querySelector('[data-task="' + task.id + '"]')?.focus();
  } catch (error) {
    displayError(createError, error.message);
  } finally {
    setBusy(createForm, false);
  }
});

for (const button of document.querySelectorAll("[data-close]")) {
  button.addEventListener("click", () => byId(button.dataset.close).close());
}
taskDialog.addEventListener("close", () => {
  board.querySelector('[data-task="' + selectedId + '"]')?.focus();
});
search.addEventListener("input", renderBoard);

try {
  const data = await request("/api/tasks");
  tasks = data.tasks;
  renderBoard();
} catch (error) {
  displayError(byId("board-error"), error.message);
} finally {
  board.setAttribute("aria-busy", "false");
}
