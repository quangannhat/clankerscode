const $ = (id) => document.getElementById(id);
const AGENTS = {
  claude: {
    name: "Claude",
    models: [
      ["", "Default model"],
      ["opus", "Opus"],
      ["sonnet", "Sonnet"],
      ["haiku", "Haiku"],
    ],
  },
  antigravity: {
    name: "Gemini",
    models: [
      ["", "Default model"],
      ["gemini-4-neon-high", "Neon (high)"],
      ["gemini-4-carbon-high", "Carbon (high)"],
      ["gemini-helium-high", "Helium (high)"],
    ],
  },
};

let overview = { cwd: "", threads: [] };
/** The open thread's id, or null while composing a new one. */
let current = null;
let seen = 0;
let agent = "claude";
/** The element that streamed text is still being added to, and its source. */
let open = null;
/** Changes with every thread switch, so late replies for another thread are dropped. */
let visit = 0;

async function api(path, body) {
  const response = await fetch(
    `/api/${path}`,
    body && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const text = await response.text();
  let value = null;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    /* The status still tells. */
  }
  if (!response.ok)
    throw Object.assign(
      new Error(
        value?.error?.message ?? value?.message ?? `The server answered ${response.status}.`,
      ),
      { status: response.status },
    );
  return value;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Fenced code, `code` and **bold**: enough to read an agent's answer. */
function format(source) {
  const out = document.createDocumentFragment();
  source.split(/^```/m).forEach((part, i) => {
    if (i % 2 === 1) {
      const pre = element("pre");
      pre.append(element("code", "", part.slice(part.indexOf("\n") + 1).trimEnd()));
      out.append(pre);
      return;
    }
    for (const piece of part.replace(/^\n+|\n+$/g, "").split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)) {
      if (/^`.+`$/.test(piece)) out.append(element("code", "", piece.slice(1, -1)));
      else if (/^\*\*.+\*\*$/.test(piece)) out.append(element("b", "", piece.slice(2, -2)));
      else out.append(piece);
    }
  });
  return out;
}

function show(event) {
  const log = $("log");
  if (event.type === "text") {
    if (!open) {
      open = { node: element("div", "text"), source: "" };
      log.append(open.node);
    }
    open.source += event.text;
    open.node.replaceChildren(format(open.source));
    return;
  }
  open = null;
  switch (event.type) {
    case "prompted": {
      const { harness, model, access, text } = event.prompt;
      const switched = log.querySelector(".speaker") && harness !== agent;
      agent = harness;
      // The composer carries on with whatever the thread last used.
      setAgent(harness, model);
      $("access").value = access;
      const speaker = element("div", `speaker ${agent}`, AGENTS[agent].name);
      const notes = [
        model,
        access === "plan" ? "plan only" : "can edit",
        switched && "picked up the thread",
      ];
      speaker.append(element("small", "", notes.filter(Boolean).join(" · ")));
      log.append(element("div", "prompt", text), speaker);
      break;
    }
    case "tool": {
      const row = element("div", `tool ${agent}`);
      row.title = event.detail;
      row.append(element("b", "", event.name), ` ${event.detail}`);
      log.append(row);
      break;
    }
    case "failed":
      log.append(element("div", "failed-note", event.message));
      break;
    case "stopped":
      log.append(element("div", "stopped-note", "Stopped."));
      break;
  }
}

function setStatus(status) {
  const running = current !== null && status === "running";
  $("send").disabled = running;
  $("stop").hidden = !running;
  $("working").hidden = !running;
}

function renderThreads() {
  const groups = Map.groupBy(overview.threads.toReversed(), (thread) => thread.project);
  const nodes = [];
  for (const [project, threads] of groups) {
    const heading = element("h2", "", project.split(/[\\/]/).filter(Boolean).at(-1) ?? project);
    heading.title = project;
    nodes.push(heading);
    for (const thread of threads) {
      const button = element("button", thread.status);
      button.type = "button";
      button.dataset.id = thread.id;
      if (thread.id === current) button.setAttribute("aria-current", "true");
      button.append(element("span", "", thread.title));
      nodes.push(button);
    }
  }
  // Rebuilding only on a change keeps keyboard focus on the list.
  const next = element("nav");
  next.append(...nodes);
  if (next.innerHTML !== $("threads").innerHTML) $("threads").replaceChildren(...next.childNodes);
  $("projects").replaceChildren(
    ...[...groups.keys()].map((path) => {
      const option = element("option");
      option.value = path;
      return option;
    }),
  );
  const thread = overview.threads.find(({ id }) => id === current);
  $("title").textContent = thread?.title ?? "New thread";
  $("project-path").textContent = thread?.project ?? "";
}

function select(id) {
  visit++;
  current = id;
  // Keeps the thread open across a reload.
  history.replaceState(null, "", id === null ? "/" : `#${id}`);
  seen = 0;
  open = null;
  $("notice").textContent = "";
  $("project-row").hidden = id !== null;
  $("log").replaceChildren();
  if (id === null) {
    const empty = element("div", "empty");
    const mascot = element("img");
    mascot.src = "/mascot.svg";
    mascot.alt = "";
    mascot.width = 200;
    empty.append(
      mascot,
      element("p", "", "No thread open. Pick a folder and send a message to start one."),
    );
    $("log").append(empty);
  }
  setStatus("idle");
  renderThreads();
}

async function refreshThread() {
  if (current === null) return;
  const mine = visit;
  const from = seen;
  let page;
  try {
    page = await api(`threads/${current}/events/${from}`);
  } catch (error) {
    if (error.status !== 404 || mine !== visit) throw error;
    select(null);
    $("notice").textContent = "That thread doesn't exist.";
    return;
  }
  // Another refresh may have shown these events already.
  if (mine !== visit || from !== seen) return;
  const log = $("log");
  const pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  page.events.forEach(show);
  seen += page.events.length;
  setStatus(page.status);
  if (pinned || from === 0) log.scrollTop = log.scrollHeight;
}

async function refreshOverview() {
  const first = !overview.cwd;
  overview = await api("threads");
  if (first) $("project").value = overview.cwd;
  renderThreads();
}

function setAgent(harness, model = "") {
  $("harness").value = harness;
  $("composer").className = harness;
  $("model").replaceChildren(
    ...AGENTS[harness].models.map(([value, label]) => {
      const option = element("option", "", label);
      option.value = value;
      option.selected = value === model;
      return option;
    }),
  );
}

/** Runs a user action and says why when it fails. */
async function attempt(action) {
  $("notice").textContent = "";
  try {
    await action();
  } catch (error) {
    $("notice").textContent = error.message;
  }
}

$("harness").addEventListener("change", () => setAgent($("harness").value));
$("new").addEventListener("click", () => {
  select(null);
  $("text").focus();
});
$("threads").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  select(Number(button.dataset.id));
  attempt(refreshThread);
});
$("stop").addEventListener("click", () => attempt(() => api(`threads/${current}/stop`, {})));
$("text").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  if (!$("send").disabled) $("composer").requestSubmit();
});
$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("text").value.trim();
  if (!text) return;
  $("send").disabled = true;
  attempt(async () => {
    try {
      const prompt = {
        harness: $("harness").value,
        model: $("model").value,
        access: $("access").value,
        text,
      };
      const mine = visit;
      const id = current ?? (await api("threads", { project: $("project").value })).id;
      await api(`threads/${id}/prompt`, prompt);
      // The user may have moved on to another thread or draft in the meantime.
      if ($("text").value.trim() === text) $("text").value = "";
      if (mine === visit && current === null) select(id);
      await Promise.all([refreshThread(), refreshOverview()]);
    } catch (error) {
      $("send").disabled = false;
      throw error;
    }
  });
});

async function poll() {
  try {
    await Promise.all([refreshThread(), refreshOverview()]);
    if ($("notice").textContent === OFFLINE) $("notice").textContent = "";
  } catch {
    $("notice").textContent = OFFLINE;
  }
  setTimeout(poll, overview.threads.some(({ status }) => status === "running") ? 400 : 2000);
}
const OFFLINE = "Can't reach the server. Retrying.";

setAgent("claude");
select(/^#\d+$/.test(location.hash) ? Number(location.hash.slice(1)) : null);
poll();
