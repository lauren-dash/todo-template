// The to-do list's page: what each view shows, how a task is drawn, and what every click and key does.
//
// Sections, in order: state and loading; what each view shows; drawing (sidebar, rows, views); changing tasks;
// Do it for me; the task drawer; lists; search and the menus; dragging (mouse, then finger); the keyboard.
// PHONE and TOUCH (from kit.js) say what kind of screen this is, wherever a phone or a finger needs its own way.
// The data rules (repeats, ordering, the recently deleted) live on the server, in store.py.

import { REPEATS, addDays, ago, atNoon, dayDiff, dueLabel, formatDay, localDay, repeatLabel } from "/assets/dates.js";
import {
  $,
  PHONE,
  TOUCH,
  actionMenu,
  closePop,
  datePicker,
  dialog,
  dropdown,
  el,
  icon,
  linkify,
  mountIcons,
  note,
  openPopover,
  toast,
} from "/assets/kit.js";
import { parseQuick } from "/assets/quickadd.js";

// ---------- state ----------
let S = { tasks: [], lists: [], olderDone: 0, deleted: 0 };
let revision = ""; // the server's stamp for the state held here: while it still matches, there is nothing to fetch
let loaded = false; // whether the tasks have been fetched at least once
let problem = null; // why the tasks could not be loaded, when they could not
let view = localStorage.getItem("todo.view") || "today";
let selected = null; // the task the keyboard acts on
let openId = null; // the task in the drawer
let showDone = false; // a list view: show its completed tasks too
let earlier = { tasks: [], more: false }; // finished tasks older than the regular load, fetched on request
let trash = []; // the recently deleted, fetched when that view opens
let shownGroups = []; // the groups last drawn, which dragging and the keyboard read
let dragging = null; // the id of the task being dragged
const leaving = new Set(); // tasks just completed, still on screen while they fade out

const VIEWS = [
  ["today", "Today", "sun"],
  ["upcoming", "Upcoming", "calendar"],
  ["all", "All tasks", "layers"],
  ["agent", "Agent", "sparkles"],
  ["done", "Done", "done"],
];
const LIST_COLORS = ["green", "blue", "purple", "orange", "pink", "gray"];
const COMMAND_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
const MOTION = !matchMedia("(prefers-reduced-motion: reduce)").matches;
// Tasks an agent is likely to finish on its own: errands, bookings, research, writing, admin.
const AGENT_READY =
  /\b(book|schedule|reserve|order|buy|purchase|find|research|compare|look up|look into|cancel|renew|return|pay|rsvp|sign up|register|draft|write|summari[sz]e|plan|email|reply|respond|send|organi[sz]e|price|quote|apply|unsubscribe|reschedule|track)\b/i;

const enc = encodeURIComponent;
const isOpen = (t) => !t.completed_at;
const task = (id) => S.tasks.find((t) => t.id === id);
const listOf = (id) => S.lists.find((l) => l.id === id);
const colorOf = (listId) => `var(--list-${(listOf(listId) || {}).color || "gray"})`;
const agentReady = (t) => isOpen(t) && !t.agent && AGENT_READY.test(t.title);
// A task the agent still has in hand. One the person has since checked off themselves no longer counts.
const agentActive = (t) => !!t.agent && isOpen(t) && ["queued", "working", "needs_you"].includes(t.agent.status);
const lastUpdate = (t) => (t.agent && t.agent.updates.at(-1)?.text) || "";
// The workspace around this page, once it has said hello; null when the page is open anywhere else.
const shell = () => (window.shellConnection && window.shellConnection.hasShell() ? window.shellConnection : null);
const OUTSIDE_STUDIO = "Open this app inside Imbue Studio to use your agent.";

// ---------- talking to the server ----------
/** Call the app's API. Answers the reply, or null after showing what went wrong. */
async function api(method, url, body) {
  try {
    const response = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    note(data.detail || "Couldn't save that. Try again.");
  } catch {
    note("Can't reach the app. Check your connection.");
  }
  return null;
}

/** Fetch the tasks and lists, and redraw if anything changed. `everything` skips the "nothing new?" shortcut. */
async function load(everything) {
  let response = null;
  let fresh = null;
  try {
    response = await fetch(`/api/state?since=${everything === true ? "" : enc(revision)}&today=${localDay()}`);
    fresh = await response.json();
  } catch {
    fresh = null;
  }
  if (!response || !response.ok || !fresh) {
    // Say so only when there is nothing to show; a list already on screen just keeps what it has until the next try.
    if (!loaded) {
      problem = {
        text: (fresh && fresh.detail) || "The app isn't answering.",
        damaged: !!response && response.status === 500,
      };
      render();
    }
    return;
  }
  const hadProblem = problem !== null;
  problem = null;
  const firstLoad = !loaded;
  loaded = true;
  if (fresh.unchanged) return hadProblem && render();
  if (!firstLoad) announceAgentNews(fresh.tasks);
  // Keep tasks added on this page whose save is still on its way.
  const unsaved = S.tasks.filter((t) => t.saving && !fresh.tasks.some((other) => other.id === t.id));
  const before = JSON.stringify([S.tasks.filter((t) => !t.saving), S.lists]);
  S = { tasks: [...fresh.tasks, ...unsaved], lists: fresh.lists, olderDone: fresh.older_done, deleted: fresh.deleted };
  revision = fresh.revision;
  // Redraw only when something changed, so hover states and scroll positions hold still.
  if (hadProblem || before !== JSON.stringify([fresh.tasks, fresh.lists])) render();
}

/** Say when the agent finished a task, got stuck, or needs an answer, wherever the person is in the app. */
function announceAgentNews(freshTasks) {
  for (const now of freshTasks) {
    const was = task(now.id);
    const status = now.agent && now.agent.status;
    if (!was || !status || (was.agent && was.agent.status) === status) continue;
    const say = {
      done: "Your agent finished",
      needs_you: "Your agent needs you on",
      failed: "Your agent couldn't finish",
    }[status];
    if (say) toast(`${say} “${now.title}”`);
  }
}

function replaceTask(fresh) {
  const index = S.tasks.findIndex((t) => t.id === fresh.id);
  if (index >= 0) S.tasks[index] = fresh;
}

// ---------- what each view shows ----------
const byOrder = (a, b) => a.order - b.order || (a.created < b.created ? -1 : 1);
const byDue = (a, b) => (a.due || "9").localeCompare(b.due || "9") || byOrder(a, b);
const newestFirst = (key) => (a, b) => (key(a) < key(b) ? 1 : -1);
const stays = (t) => isOpen(t) || leaving.has(t.id);

/**
 * The groups of the current view, top to bottom: { label, tasks, tone?, sub?, dot?, keep?, drop? }.
 * `drop` marks a group tasks can be dragged within and into: it holds what a task dropped there takes on
 * (a due day, a list, or nothing but its new place). `keep` shows the group even while it is empty.
 */
function groups() {
  const tasks = S.tasks;
  const today = localDay();
  if (view === "today") {
    const finishedToday = (t) =>
      t.agent && t.agent.status === "done" && t.completed_at && localDay(new Date(t.completed_at)) === today;
    return [
      { label: "Overdue", tone: "danger", tasks: tasks.filter((t) => stays(t) && t.due && t.due < today).sort(byDue) },
      { label: "Today", tasks: tasks.filter((t) => stays(t) && t.due === today).sort(byOrder), drop: { due: today } },
      {
        label: "Done by your agent today",
        tasks: tasks.filter((t) => finishedToday(t) && !leaving.has(t.id)).sort(newestFirst((t) => t.completed_at)),
      },
    ];
  }
  if (view === "upcoming") {
    const days = [1, 2, 3, 4, 5, 6, 7].map((ahead) => {
      const day = addDays(ahead);
      const label = ahead === 1 ? "Tomorrow" : atNoon(day).toLocaleDateString(undefined, { weekday: "long" });
      return {
        label,
        sub: formatDay(day),
        keep: ahead <= 2,
        drop: { due: day },
        tasks: tasks.filter((t) => stays(t) && t.due === day).sort(byOrder),
      };
    });
    return [
      ...days,
      { label: "Later", tasks: tasks.filter((t) => stays(t) && t.due && t.due > addDays(7)).sort(byDue) },
    ];
  }
  if (view === "all") {
    return S.lists.map((list) => ({
      label: list.name,
      dot: colorOf(list.id),
      drop: { list: list.id },
      tasks: tasks.filter((t) => stays(t) && t.list === list.id).sort(byOrder),
    }));
  }
  if (view === "agent") {
    const handed = tasks.filter((t) => t.agent);
    const withStatus = (...statuses) =>
      handed.filter((t) => statuses.includes(t.agent.status) && (isOpen(t) || t.agent.status === "done"));
    return [
      { label: "Needs you", tone: "warn", tasks: withStatus("needs_you") },
      { label: "In progress", tasks: withStatus("queued", "working") },
      { label: "Done by your agent", tasks: withStatus("done").sort(newestFirst((t) => t.agent.updated_at)) },
      { label: "Couldn't finish", tone: "danger", tasks: withStatus("failed") },
    ];
  }
  if (view === "done") {
    const known = new Set(tasks.map((t) => t.id));
    const done = [...tasks.filter((t) => t.completed_at), ...earlier.tasks.filter((t) => !known.has(t.id))].sort(
      newestFirst((t) => t.completed_at),
    );
    const days = new Map();
    for (const t of done) {
      const day = localDay(new Date(t.completed_at));
      days.set(day, [...(days.get(day) || []), t]);
    }
    return [...days].map(([day, onDay]) => ({
      label: day === today ? "Today" : day === addDays(-1) ? "Yesterday" : formatDay(day, true),
      tasks: onDay,
    }));
  }
  if (view === "trash") return [{ label: "", tasks: trash }];
  if (view.startsWith("list:")) {
    const listId = view.slice(5);
    const open = { label: "", drop: {}, tasks: tasks.filter((t) => stays(t) && t.list === listId).sort(byOrder) };
    const completed = tasks
      .filter((t) => t.completed_at && !leaving.has(t.id) && t.list === listId)
      .sort(newestFirst((t) => t.completed_at));
    return showDone ? [open, { label: "Completed", tasks: completed }] : [open];
  }
  return [];
}

const visibleIds = () => groups().flatMap((group) => group.tasks.map((t) => t.id));

function counts() {
  const open = S.tasks.filter(isOpen);
  const today = localDay();
  return {
    today: open.filter((t) => t.due && t.due <= today).length,
    upcoming: open.filter((t) => t.due && t.due > today).length,
    all: open.length,
    agent: S.tasks.filter(agentActive).length,
    agentNeeds: S.tasks.filter((t) => agentActive(t) && t.agent.status === "needs_you").length,
    agentWorking: S.tasks.some((t) => agentActive(t) && t.agent.status !== "needs_you"),
  };
}

// ---------- drawing ----------
function go(to) {
  view = to;
  localStorage.setItem("todo.view", to);
  selected = null;
  showDone = false;
  document.body.classList.remove("nav-open");
  render();
  $("scroller").scrollTop = 0;
  if (to === "trash") loadTrash();
}

function drawSidebar() {
  const count = counts();
  const badge = (number) => (number ? el("span", { class: "n" }, String(number)) : null);
  $("views").replaceChildren(
    ...VIEWS.map(([id, name, glyph]) => {
      const agentMark =
        id !== "agent"
          ? null
          : count.agentNeeds
            ? el("span", { class: "attn", title: count.agentNeeds + " need your answer" }, String(count.agentNeeds))
            : count.agentWorking
              ? el("span", { class: "pulse", title: "Your agent is working" })
              : null;
      return el(
        "button",
        { class: "bare nav", type: "button", "aria-current": view === id ? "page" : null, onclick: () => go(id) },
        icon(glyph),
        name,
        agentMark,
        id === "done" ? null : badge(count[id]),
      );
    }),
  );
  $("lists").replaceChildren(
    ...S.lists.map((list) =>
      el(
        "button",
        {
          class: "bare nav",
          type: "button",
          "aria-current": view === "list:" + list.id ? "page" : null,
          onclick: () => go("list:" + list.id),
        },
        el("span", { class: "dot", style: `background:${colorOf(list.id)}` }),
        list.name,
        badge(S.tasks.filter((t) => isOpen(t) && t.list === list.id).length),
      ),
    ),
  );
}

function statusChip(t, place) {
  const status = t.agent.status;
  const label = {
    queued: "Starting",
    working: "Agent working",
    needs_you: "Needs you",
    done: "Done by agent",
    failed: "Couldn't finish",
  }[status];
  const glyph = { needs_you: "alert", done: "check", failed: "x", queued: "sparkles" }[status];
  return el(
    "span",
    { class: ["status", status, place].filter(Boolean).join(" "), title: lastUpdate(t) || label },
    glyph ? icon(glyph) : el("span", { class: "spin" }),
    label,
  );
}

function row(t, group) {
  const done = !!t.completed_at && !leaving.has(t.id);
  const check = el(
    "button",
    {
      class: "bare check",
      type: "button",
      "aria-label": (done ? "Mark not done: " : "Complete: ") + t.title,
      onclick: (e) => {
        e.stopPropagation();
        toggleDone(t, check);
      },
    },
    icon("check"),
  );
  // A phone has no room beside the task's name, so there the agent's status sits under it (app.css shows one).
  const details = t.agent ? [statusChip(t, "under")] : [];
  const dueShownByGroup =
    (view === "today" && t.due === localDay()) ||
    (view === "upcoming" && t.due && dayDiff(t.due) <= 7 && dayDiff(t.due) > 0);
  if (t.due && !dueShownByGroup) {
    const [label, tone] = dueLabel(t.due);
    details.push(el("span", { class: isOpen(t) ? tone : "" }, icon("calendar"), label));
  }
  if (t.repeat)
    details.push(
      el(
        "span",
        { title: repeatLabel(t.repeat) },
        icon("repeat"),
        dueShownByGroup || !t.due ? repeatLabel(t.repeat) : null,
      ),
    );
  if (!view.startsWith("list:") && view !== "all" && listOf(t.list)) {
    details.push(
      el("span", {}, el("span", { class: "dot", style: `background:${colorOf(t.list)}` }), listOf(t.list).name),
    );
  }
  if (t.notes) details.push(el("span", { title: "Has notes" }, icon("note")));
  if (t.source)
    details.push(
      el("span", { title: "Imported from " + t.source.label }, icon(sourceGlyph(t.source.label)), t.source.label),
    );
  if (t.agent && lastUpdate(t) && t.agent.status !== "queued")
    details.push(el("span", { class: "agentline" }, "Agent: ", linkify(lastUpdate(t))));
  const handOff = el(
    "button",
    {
      class: "bare doit" + (agentReady(t) ? " ready" : ""),
      type: "button",
      title: "Hand this to your agent (D)",
      "aria-label": "Do it for me: " + t.title,
      onclick: (e) => {
        e.stopPropagation();
        // A finger scrolling past can land here, so a tap opens the task at its Start button instead of starting.
        TOUCH.matches ? openDetail(t.id, true) : handOffTask(t, "");
      },
    },
    icon("sparkles"),
    el("span", { class: "lbl" }, "Do it for me"),
  );
  const movable = !!group.drop && isOpen(t);
  return el(
    "li",
    {
      class: ["row", done && "done", leaving.has(t.id) && t.completed_at && "leaving"].filter(Boolean).join(" "),
      id: "row-" + t.id,
      "data-id": t.id,
      tabindex: "-1",
      "aria-selected": String(selected === t.id),
      // Moved by dragging with a mouse, or by pressing and holding with a finger.
      "data-movable": movable,
      draggable: movable && !TOUCH.matches ? "true" : null,
      onclick: () => openDetail(t.id),
    },
    check,
    el("div", { class: "row-main" }, el("div", { class: "row-title" }, t.title), el("div", { class: "meta" }, details)),
    el("div", { class: "row-side" }, t.agent ? statusChip(t) : isOpen(t) ? handOff : null),
  );
}

function trashRow(t) {
  const restore = el(
    "button",
    { type: "button", "data-size": "small", onclick: () => restoreTask(t) },
    icon("undo"),
    "Restore",
  );
  const details = [
    el("span", {}, "Deleted " + ago(t.deleted_at)),
    listOf(t.list) &&
      el("span", {}, el("span", { class: "dot", style: `background:${colorOf(t.list)}` }), listOf(t.list).name),
  ];
  return el(
    "li",
    { class: "row", id: "row-" + t.id, "data-id": t.id },
    el("span", {}),
    el(
      "div",
      { class: "row-main", style: "cursor:default" },
      el("div", { class: "row-title" }, t.title),
      el("div", { class: "meta" }, details),
    ),
    el("div", { class: "row-side" }, restore),
  );
}

/** The suggestion on Today: what the agent could take off the person's plate. Dismissed once, it stays gone. */
function hero() {
  if (view !== "today" || localStorage.getItem("todo.hero") === "hidden") return null;
  const picks = S.tasks.filter((t) => agentReady(t) && t.due && t.due <= localDay()).sort(byOrder);
  if (!picks.length) return null;
  const hide = () => {
    localStorage.setItem("todo.hero", "hidden");
    render();
  };
  return el(
    "div",
    { class: "hero" },
    el("span", { class: "hero-icon" }, icon("sparkles")),
    el(
      "div",
      { class: "hero-text" },
      el(
        "b",
        {},
        picks.length === 1
          ? "Your agent can do one of today's tasks for you"
          : `Your agent can do ${Math.min(picks.length, 3)} of today's tasks for you`,
      ),
      el("span", {}, "It works in your chat and checks with you before paying or messaging anyone."),
    ),
    el("button", { type: "button", "data-variant": "primary", onclick: () => openDetail(picks[0].id, true) }, "Try it"),
    el(
      "button",
      { class: "bare iconbtn", type: "button", "aria-label": "Hide suggestion", title: "Hide", onclick: hide },
      icon("x"),
    ),
  );
}

/** A page with nothing to list: a glyph, an optional heading, one line of body text, then anything more. */
function emptyState(glyph, title, text, ...more) {
  return el(
    "div",
    { class: "empty" },
    el("div", { class: "art" }, icon(glyph)),
    title && el("h2", {}, title),
    el("p", {}, text),
    more,
  );
}

/** Shown when the whole app holds no open task: where to start, instead of a blank list. */
function starterView() {
  const card = (number, title, text, more) =>
    el("div", {}, el("span", { class: "step" }, number), el("b", {}, title), text, more);
  return emptyState(
    "inbox",
    "",
    "Import your tasks, or type one above.",
    sourceButtons(),
    el(
      "div",
      { class: "how" },
      card("1", "Add a task", "Type it above in plain words, like “Book dentist friday #personal”."),
      card("2", "Hand it off", "Press Do it for me on a task and your agent does it in your chat."),
      card(
        "3",
        "Make it yours",
        "Ask your agent to change anything about how this app works.",
        el("button", { type: "button", "data-size": "small", onclick: (e) => makeItYours(e.currentTarget) }, "See ideas"),
      ),
    ),
  );
}

function emptyView() {
  if (!S.tasks.some(isOpen) && !["agent", "done", "trash"].includes(view)) return starterView();
  if (view === "today") {
    const tomorrow = S.tasks.some((t) => isOpen(t) && t.due === addDays(1));
    return emptyState(
      "sun",
      "All clear for today",
      tomorrow
        ? "A few things are due tomorrow. Enjoy the quiet."
        : "Nothing due. Add a task above, or hand one to your agent.",
    );
  }
  if (view === "agent") {
    const step = (number, title, text) =>
      el("div", {}, el("span", { class: "step" }, number), el("b", {}, title), text);
    return emptyState(
      "sparkles",
      "Hand off the busywork",
      "Any task can be done for you. Press Do it for me on a task and your agent gets to work.",
      el(
        "div",
        { class: "how" },
        step(
          "1",
          "Pick a task",
          TOUCH.matches
            ? "Open any task and press Start under Do it for me."
            : "Hover any task and press Do it for me, or select it and press D.",
        ),
        step(
          "2",
          "It gets to work",
          "The task goes to your chat. Your agent uses your connected accounts and a browser you can watch.",
        ),
        step(
          "3",
          "It reports back",
          "Progress shows on the task. It asks before paying, messaging anyone, or anything it can't undo.",
        ),
      ),
    );
  }
  if (view === "done") return emptyState("done", "Nothing finished yet", "Completed tasks collect here, day by day.");
  if (view === "trash") return emptyState("trash", "Nothing deleted", "Deleted tasks are kept here for 30 days.");
  if (view === "upcoming")
    return emptyState(
      "calendar",
      "Nothing scheduled",
      "Give a task a date, like “tomorrow” or “fri”, and it shows here.",
    );
  return emptyState("layers", "No tasks here", "Add one above. Try “Water the plants every monday #personal”.");
}

/** Shown instead of the list when the tasks could not be loaded at all. */
function problemView() {
  const askAgent = () => {
    if (!shell()) return note(OUTSIDE_STUDIO);
    shell().draftText(
      `My To-do app can't load its tasks. It says: "${problem.text}" Please repair it, using the backup copy beside the file or the workspace backup if needed.`,
    );
    toast("It's in your chat box. Send it and your agent will take a look.");
  };
  // The server's own words go to the agent; the person gets the plain version.
  const plainly = problem.damaged
    ? "The file your tasks are saved in is damaged. Your tasks aren't lost: your agent can repair it from the copy kept beside it."
    : "The app isn't answering. It may still be starting up.";
  return emptyState(
    "alert",
    "Your tasks couldn't be loaded",
    plainly,
    el(
      "div",
      { class: "actions" },
      el("button", { type: "button", onclick: () => load(true) }, "Try again"),
      problem.damaged &&
        el("button", { type: "button", "data-variant": "primary", onclick: askAgent }, "Ask your agent to fix it"),
    ),
  );
}

function footnotes() {
  const notes = [];
  const showsExample = shownGroups.some((group) => group.tasks.some((t) => t.sample));
  if (showsExample && view !== "agent") {
    notes.push(
      el(
        "div",
        { class: "footnote tiny" },
        "The example tasks are here to show how it works.",
        el("button", { type: "button", "data-size": "small", onclick: clearExamples }, "Clear examples"),
      ),
    );
  }
  if (view.startsWith("list:")) {
    const finished = S.tasks.filter((t) => t.completed_at && t.list === view.slice(5)).length;
    const toggle = () => {
      showDone = !showDone;
      render();
    };
    if (finished)
      notes.push(
        el(
          "div",
          { class: "footnote" },
          el(
            "button",
            { type: "button", "data-variant": "ghost", "data-size": "small", onclick: toggle },
            `${showDone ? "Hide" : "Show"} ${finished} completed`,
          ),
        ),
      );
  }
  if (view === "done") {
    const older = earlier.tasks.length ? earlier.more : S.olderDone > 0;
    notes.push(
      el(
        "div",
        { class: "footnote" },
        older && el("button", { type: "button", "data-size": "small", onclick: loadEarlier }, "Show earlier"),
        S.deleted > 0 &&
          el(
            "button",
            { type: "button", "data-variant": "ghost", "data-size": "small", onclick: () => go("trash") },
            `Recently deleted (${S.deleted})`,
          ),
      ),
    );
  }
  if (view === "agent" && S.tasks.some((t) => t.agent)) {
    notes.push(
      el(
        "p",
        { class: "footnote tiny" },
        "Hand off any task with Do it for me. Your agent asks before paying, messaging anyone, or doing anything it can't undo.",
      ),
    );
  }
  return notes;
}

function drawMain() {
  const list = view.startsWith("list:") ? listOf(view.slice(5)) : null;
  if (view.startsWith("list:") && !list && !problem) return go("today");
  if (!VIEWS.some(([id]) => id === view) && view !== "trash" && !list) view = "today";
  const title = list ? list.name : view === "trash" ? "Recently deleted" : VIEWS.find(([id]) => id === view)[1];
  $("title").textContent = title;
  document.title = title + " · To-do";
  $("subtitle").textContent =
    {
      today: new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" }),
      agent: "Tasks your agent is doing for you",
      upcoming: "Next seven days and beyond",
      trash: "Kept for 30 days",
    }[view] || "";
  const canDelete = S.lists.length > 1;
  const listMenu = (e) =>
    actionMenu(e.currentTarget, {
      heading: list.name,
      items: [
        { label: "Edit list", run: () => editList(list) },
        canDelete && { label: "Delete list", run: () => deleteList(list) },
      ].filter(Boolean),
    });
  // Two buttons where there is room; on a phone, one menu (app.css shows the one that fits).
  const listButtons = list && [
    el(
      "button",
      { class: "wide", type: "button", "data-variant": "ghost", "data-size": "small", onclick: () => editList(list) },
      "Edit",
    ),
    canDelete &&
      el(
        "button",
        {
          class: "wide",
          type: "button",
          "data-variant": "ghost",
          "data-size": "small",
          onclick: () => deleteList(list),
        },
        "Delete list",
      ),
    el(
      "button",
      { class: "bare iconbtn narrow", type: "button", "aria-label": "List options", onclick: listMenu },
      icon("more"),
    ),
  ];
  $("titleright").replaceChildren(...(listButtons || []).filter(Boolean));
  $("addrow").hidden = ["done", "agent", "trash"].includes(view) || !!problem;
  if (problem) return $("content").replaceChildren(problemView());
  shownGroups = groups();
  const body = [hero()];
  if (!shownGroups.some((group) => group.tasks.length)) body.push(emptyView());
  else {
    shownGroups.forEach((group, index) => {
      if (!group.tasks.length && !group.keep) return;
      const head =
        group.label &&
        el(
          "div",
          { class: "group-head" + (group.tone ? " " + group.tone : "") },
          group.dot && el("span", { class: "dot", style: `background:${group.dot};margin:0 2px 0 0` }),
          group.label,
          group.sub && el("span", { class: "n" }, group.sub),
          el("span", { class: "n" }, String(group.tasks.length || "")),
        );
      body.push(
        el(
          "section",
          { class: "group", "data-group": String(index) },
          head,
          el(
            "ul",
            {},
            group.tasks.map((t) => (view === "trash" ? trashRow(t) : row(t, group))),
          ),
        ),
      );
    });
  }
  $("content").replaceChildren(...body.filter(Boolean), ...footnotes());
}

function render() {
  drawSidebar();
  drawMain();
  if (openId) task(openId) ? drawDetail() : closeDetail();
}

// ---------- quick add ----------
let ignored = new Set(); // phrases the person asked to keep as plain words, as "kind:phrase"
const readQuick = () => parseQuick($("quickin").value, S.lists, ignored);

function drawPills() {
  const pills = readQuick().found.map((found) => {
    const label =
      found.label ||
      (found.kind === "due"
        ? dueLabel(found.value)[0]
        : found.kind === "repeat"
          ? repeatLabel(found.value)
          : listOf(found.value).name);
    const keepAsText = () => {
      ignored.add(found.kind + ":" + found.raw.toLowerCase());
      drawPills();
      $("quickin").focus();
    };
    return el(
      "span",
      { class: "pill" },
      found.kind === "list" &&
        el("span", { class: "dot", style: `background:${colorOf(found.value)};margin:0;width:6px;height:6px` }),
      found.kind === "repeat" && icon("repeat"),
      label,
      el(
        "button",
        {
          class: "bare",
          type: "button",
          "aria-label": `Keep “${found.raw}” as text`,
          title: "Keep as text",
          onclick: keepAsText,
        },
        icon("x"),
      ),
    );
  });
  $("pills").replaceChildren(...pills);
  $("quick").classList.toggle("has-text", !!$("quickin").value.trim());
}

/** What a new task takes from the view it is added in. */
function viewDefaults() {
  if (view.startsWith("list:")) return { list: view.slice(5) };
  if (view === "today") return { due: addDays(0) };
  if (view === "upcoming") return { due: addDays(1) };
  return {};
}

const newId = () =>
  "t-" + Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => byte.toString(16).padStart(2, "0")).join("");

async function quickAdd() {
  const read = readQuick();
  if (!read.title) return;
  const fields = { list: (S.lists[0] || {}).id, due: null, repeat: null, ...viewDefaults() };
  for (const key of ["due", "list", "repeat"]) if (key in read) fields[key] = read[key];
  // A repeating task needs a day to start from.
  if (fields.repeat && !fields.due) fields.due = addDays(0);
  const order = Math.max(0, ...S.tasks.map((t) => t.order)) + 1;
  const added = {
    id: newId(),
    title: read.title,
    notes: "",
    ...fields,
    order,
    created: new Date().toISOString(),
    completed_at: null,
    agent: null,
  };
  $("quickin").value = "";
  ignored = new Set();
  drawPills();
  // Show the task at once; the save follows, and the task is taken back if the save fails.
  S.tasks.push(added);
  added.saving = api("POST", "/api/tasks", {
    id: added.id,
    title: added.title,
    list: added.list,
    due: added.due,
    repeat: added.repeat,
  });
  selected = added.id;
  render();
  const saved = await added.saving;
  delete added.saving;
  if (!saved) {
    S.tasks = S.tasks.filter((t) => t !== added);
    return render();
  }
  replaceTask(saved);
  // Added somewhere this view won't show it: say where it went.
  if (!visibleIds().includes(added.id))
    toast("Added to " + (added.due ? dueLabel(added.due)[0] : (listOf(added.list) || {}).name));
}

// ---------- changing tasks ----------
async function patch(t, fields) {
  Object.assign(t, fields);
  render();
  if (t.saving) await t.saving;
  const saved = await api("PATCH", "/api/tasks/" + enc(t.id), fields);
  if (saved) replaceTask(saved);
  else load();
  render();
}

function neighbour(id) {
  const ids = visibleIds().filter((other) => !leaving.has(other) || other === id);
  const index = ids.indexOf(id);
  return ids[index + 1] || ids[index - 1] || null;
}

async function setDone(t, done) {
  if (t.saving) await t.saving;
  const result = await api("POST", `/api/tasks/${enc(t.id)}/complete`, { done, today: localDay() });
  if (!result) {
    load(true);
    return null;
  }
  replaceTask(result.task);
  if (result.next && !task(result.next.id)) S.tasks.push(result.next);
  if (!leaving.has(t.id)) render();
  // Reopening takes back the occurrence a repeating task left behind, which only the server knows.
  if (!done) load(true);
  return result;
}

async function toggleDone(t, checkbox) {
  if (t.completed_at) {
    t.completed_at = null;
    render();
    return setDone(t, false);
  }
  if (checkbox) checkbox.classList.add("popping");
  t.completed_at = new Date().toISOString();
  leaving.add(t.id);
  // Let the tick land, then fade the row out where the view no longer shows finished tasks.
  const staysVisible = view === "done" || (view.startsWith("list:") && showDone);
  setTimeout(
    () => {
      render();
      setTimeout(
        () => {
          leaving.delete(t.id);
          render();
        },
        MOTION ? 320 : 0,
      );
    },
    MOTION && !staysVisible ? 400 : 0,
  );
  if (selected === t.id) selected = neighbour(t.id);
  const result = await setDone(t, true);
  if (!result) return;
  const next = result.next ? ` Next: ${dueLabel(result.next.due)[0]}.` : "";
  toast(`Completed “${t.title}”.${next}`, () => setDone(t, false));
}

async function removeTask(t) {
  S.tasks = S.tasks.filter((other) => other.id !== t.id);
  if (openId === t.id) closeDetail();
  else render();
  if (t.saving) await t.saving;
  if (!(await api("DELETE", "/api/tasks/" + enc(t.id)))) return load();
  S.deleted += 1;
  toast(`Deleted “${t.title}”`, () => restoreTask(t));
}

async function restoreTask(t) {
  if (!(await api("POST", `/api/tasks/${enc(t.id)}/restore`))) return;
  trash = trash.filter((other) => other.id !== t.id);
  await load(true);
  render();
}

async function clearExamples() {
  const cleared = await api("POST", "/api/samples/clear");
  if (!cleared) return;
  S.tasks = S.tasks.filter((t) => !cleared.ids.includes(t.id));
  S.deleted += cleared.ids.length;
  render();
  toast(`Cleared ${cleared.ids.length} example${cleared.ids.length === 1 ? "" : "s"}`, async () => {
    for (const id of cleared.ids) await api("POST", `/api/tasks/${enc(id)}/restore`);
    load(true);
  });
}

async function loadEarlier() {
  const oldest = [...S.tasks.filter((t) => t.completed_at), ...earlier.tasks].map((t) => t.completed_at).sort()[0];
  const page = await api("GET", "/api/tasks/done" + (oldest ? "?before=" + enc(oldest) : ""));
  if (!page) return;
  earlier = { tasks: [...earlier.tasks, ...page.tasks], more: page.more };
  render();
}

async function loadTrash() {
  const page = await api("GET", "/api/tasks/deleted");
  if (!page) return;
  trash = page.tasks;
  S.deleted = trash.length;
  if (view === "trash") render();
}

// ---------- Do it for me ----------
/** Hand a task to the agent: mark it on the task, then send the message that starts the work to the chat. */
async function handOffTask(t, instructions) {
  if (!shell()) return note(OUTSIDE_STUDIO);
  if (t.saving) await t.saving;
  const result = await api("POST", `/api/tasks/${enc(t.id)}/handoff`, { note: instructions || "" });
  if (!result) return;
  shell().startWithText(result.message);
  replaceTask(result.task);
  render();
  toast(`Your agent is on “${t.title}”`);
}

async function takeBack(t) {
  const saved = await api("DELETE", `/api/tasks/${enc(t.id)}/agent`);
  if (!saved) return;
  replaceTask(saved);
  render();
}

/** A nudge for a hand-off that has gone quiet, so a task never sits on "Starting" for good. */
function quietFor(agent) {
  const minutes = (Date.now() - new Date(agent.updated_at)) / 60000;
  if (agent.status === "queued" && minutes > 2)
    return "Your agent hasn't picked this up yet. Check your chat, or try again.";
  if (agent.status === "working" && minutes > 20)
    return "No update for a while. Check your chat to see how it's going.";
  return null;
}

function agentPanel(t) {
  const agent = t.agent;
  if (!agent) {
    if (t.completed_at) return null;
    const instructions = el("textarea", {
      id: "agentnote",
      placeholder: "Anything it should know? e.g. “under $40”, “use my work email”",
      "aria-label": "Instructions for your agent",
    });
    const start = () => handOffTask(t, instructions.value);
    instructions.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      start();
    });
    return el(
      "div",
      { class: "agentbox" },
      el("h3", {}, icon("sparkles"), "Do it for me"),
      el(
        "p",
        {},
        "Your agent does this task in your chat, using your connected accounts. It checks with you before paying, messaging anyone, or anything it can't undo, and reports its progress right here.",
      ),
      instructions,
      el(
        "div",
        { class: "actions" },
        el(
          "button",
          { type: "button", "data-variant": "primary", onclick: start },
          icon("sparkles"),
          "Start",
          el("kbd", {}, COMMAND_KEY + "↵"),
        ),
      ),
    );
  }
  const heading = {
    queued: "Handed to your agent",
    working: "Your agent is on it",
    needs_you: "Your agent needs you",
    done: "Done by your agent",
    failed: "Your agent couldn't finish",
  }[agent.status];
  const fallback = {
    queued: "Handed off.",
    working: "Working on it.",
    needs_you: "Needs your answer.",
    done: "Done.",
    failed: "Couldn't finish.",
  };
  const quiet = quietFor(agent);
  const needsYou = agent.status === "needs_you";
  const chatLink =
    agent.chat_url &&
    shell() &&
    el(
      "a",
      { class: "btn", href: agent.chat_url, "data-variant": needsYou ? "primary" : null },
      icon("chat"),
      needsYou ? "Answer in the chat" : "Open the chat",
    );
  const retry =
    (quiet || ["failed", "done"].includes(agent.status)) &&
    el("button", { type: "button", onclick: () => handOffTask(t, agent.note) }, "Try again");
  return el(
    "div",
    { class: "agentbox" },
    el("h3", {}, icon("sparkles"), heading, statusChip(t)),
    agent.note && el("p", {}, "Your instructions: " + agent.note),
    el(
      "ul",
      { class: "timeline" },
      [...agent.updates]
        .reverse()
        .map((update) =>
          el(
            "li",
            { class: update.status },
            el("div", {}, linkify(update.text || fallback[update.status])),
            el("div", { class: "when" }, ago(update.at)),
          ),
        ),
    ),
    quiet && el("p", {}, quiet),
    needsYou && !chatLink && el("p", {}, "Answer it in your chat."),
    el(
      "div",
      { class: "actions" },
      chatLink,
      retry,
      el(
        "button",
        { type: "button", "data-variant": "ghost", onclick: () => takeBack(t) },
        agentActive(t) ? "Take it back" : "Clear agent status",
      ),
    ),
  );
}

// ---------- the task drawer ----------
let focusInstructions = false;

function openDetail(id, toInstructions) {
  openId = id;
  selected = id;
  focusInstructions = !!toInstructions;
  document.body.classList.add("detail-open");
  render();
}

function closeDetail() {
  openId = null;
  document.body.classList.remove("detail-open", "nav-open");
  $("drawer").replaceChildren();
  delete $("drawer").dataset.id;
  render();
}

function drawDetail() {
  const t = task(openId);
  const drawer = $("drawer");
  const active = document.activeElement;
  const agentState = JSON.stringify(t.agent);
  // Redrawing under the cursor would lose what is being typed, so while a field has focus only the agent
  // card is refreshed (and that only when the agent said something new).
  if (drawer.contains(active) && active.matches("textarea, input") && drawer.dataset.id === t.id) {
    const slot = drawer.querySelector(".agentslot");
    if (slot && (!slot.contains(active) || slot.dataset.agent !== agentState)) {
      slot.replaceChildren(...[agentPanel(t)].filter(Boolean));
      slot.dataset.agent = agentState;
    }
    return;
  }
  const signature = JSON.stringify([t, S.lists, !!shell()]);
  if (drawer.dataset.id === t.id && drawer.dataset.signature === signature && !focusInstructions) return;
  // A change made from the keyboard keeps its place: focus returns to the same control once redrawn.
  const focusedControl =
    drawer.dataset.id === t.id && drawer.contains(active) && active !== drawer
      ? active.dataset.k || active.textContent
      : null;
  drawer.dataset.id = t.id;
  drawer.dataset.signature = signature;
  const open = openPopover();
  if (open && drawer.contains(open.anchor)) closePop();

  const title = el("textarea", { rows: "1", "aria-label": "Title", enterkeyhint: "done" });
  title.value = t.title;
  title.addEventListener("keydown", (e) => {
    if (e.key === "Enter") e.preventDefault();
    if (e.key === "Escape") title.value = t.title;
    if (e.key === "Enter" || e.key === "Escape") title.blur();
  });
  title.addEventListener("blur", () => {
    const typed = title.value.replace(/\s+/g, " ").trim();
    if (!typed) title.value = t.title;
    else if (typed !== t.title) patch(t, { title: typed });
  });
  const notes = el("textarea", { id: "d-notes", placeholder: "Add notes, links, or details for your agent" });
  notes.value = t.notes || "";
  notes.addEventListener(
    "blur",
    () => notes.value.trim() !== (t.notes || "") && patch(t, { notes: notes.value.trim() }),
  );
  const check = el(
    "button",
    {
      class: "bare check" + (t.completed_at ? " on" : ""),
      type: "button",
      "aria-label": t.completed_at ? "Mark not done" : "Complete",
      onclick: () => toggleDone(t, check),
    },
    icon("check"),
  );
  const dueButton = (label, day) =>
    el(
      "button",
      {
        class: "bare chipbtn",
        type: "button",
        "aria-pressed": String((t.due || null) === day),
        onclick: () => patch(t, { due: day }),
      },
      label,
    );
  const otherDay = t.due && t.due !== addDays(0) && t.due !== addDays(1);
  const setRepeat = (repeat) => patch(t, repeat && !t.due ? { repeat, due: addDays(0) } : { repeat: repeat || null });

  drawer.replaceChildren(
    el(
      "div",
      { class: "d-head" },
      // On a phone the task fills the screen, and this leads back to the list.
      el(
        "button",
        {
          class: "d-back",
          type: "button",
          "data-variant": "ghost",
          "aria-label": "Back to " + $("title").textContent,
          onclick: closeDetail,
        },
        icon("left"),
        el("span", {}, $("title").textContent),
      ),
      el(
        "span",
        { class: "d-label" + (t.completed_at ? " done" : "") },
        t.completed_at ? "Completed " + ago(t.completed_at) : "Task",
      ),
      el("span", { class: "sp" }),
      el(
        "button",
        {
          class: "bare iconbtn danger",
          type: "button",
          "aria-label": "Delete task",
          title: "Delete task",
          onclick: () => removeTask(t),
        },
        icon("trash"),
      ),
      el(
        "button",
        {
          class: "bare iconbtn d-close",
          type: "button",
          "aria-label": "Close",
          title: "Close (Esc)",
          onclick: closeDetail,
        },
        icon("x"),
      ),
    ),
    el(
      "div",
      { class: "d-body" },
      el("div", { class: "d-title" }, check, title),
      el("div", { class: "agentslot", "data-agent": agentState }, agentPanel(t)),
      el(
        "div",
        { class: "props" },
        el("label", {}, "List"),
        dropdown({
          label: "List",
          value: t.list,
          options: S.lists.map((list) => ({ value: list.id, label: list.name, dot: colorOf(list.id) })),
          onChange: (list) => patch(t, { list }),
        }),
        el("label", {}, "Due"),
        el(
          "div",
          { class: "chips" },
          dueButton("No date", null),
          dueButton("Today", addDays(0)),
          dueButton("Tomorrow", addDays(1)),
          datePicker({
            value: t.due,
            label: otherDay ? dueLabel(t.due)[0] : null,
            onChange: (due) => patch(t, { due }),
          }),
        ),
        el("label", {}, "Repeat"),
        dropdown({
          label: "Repeat",
          value: t.repeat || "",
          options: [{ value: "", label: "Never" }, ...REPEATS.map(([value, label]) => ({ value, label }))],
          onChange: setRepeat,
        }),
        t.source && el("label", {}, "From"),
        // A link only for a web address: anything else an agent wrote there is shown as the name alone.
        t.source &&
          (/^https?:\/\//.test(t.source.url || "")
            ? el(
                "a",
                { class: "fromlink", href: t.source.url, target: "_blank", rel: "noopener" },
                icon(sourceGlyph(t.source.label)),
                t.source.label,
                el("span", { class: "open" }, "Open original", icon("external")),
              )
            : el("span", { class: "fromlink" }, icon(sourceGlyph(t.source.label)), t.source.label)),
      ),
      el("div", { class: "notes" }, el("label", { for: "d-notes" }, "Notes"), notes),
    ),
    el(
      "div",
      { class: "d-foot" },
      el("span", {}, "Created " + ago(t.created)),
      el("span", { class: "keyhint" }, el("kbd", {}, "Esc"), " to close"),
    ),
  );
  if (focusedControl)
    [...drawer.querySelectorAll("button")]
      .find((button) => (button.dataset.k || button.textContent) === focusedControl)
      ?.focus();
  if (focusInstructions) {
    focusInstructions = false;
    // With a keyboard, go straight to typing. On a touch screen that would cover half the page with the
    // on-screen keyboard, so only bring the card into sight.
    setTimeout(
      () => (TOUCH.matches ? $("agentnote")?.scrollIntoView({ block: "center" }) : $("agentnote")?.focus()),
      30,
    );
  }
}

// ---------- lists ----------
const swatches = (value) => ({
  value,
  options: LIST_COLORS.map((color) => ({ value: color, color: `var(--list-${color})`, label: color })),
});

async function addList() {
  closeNav();
  const answer = await dialog({
    title: "New list",
    input: "",
    swatches: swatches(LIST_COLORS[S.lists.length % LIST_COLORS.length]),
    confirmLabel: "Create list",
  });
  if (!answer) return;
  const list = await api("POST", "/api/lists", { name: answer.text, color: answer.choice });
  if (!list) return;
  S.lists.push(list);
  go("list:" + list.id);
}

async function editList(list) {
  const answer = await dialog({
    title: "Edit list",
    input: list.name,
    swatches: swatches(list.color),
    confirmLabel: "Save",
  });
  if (!answer || (answer.text === list.name && answer.choice === list.color)) return;
  const saved = await api("PATCH", "/api/lists/" + enc(list.id), { name: answer.text, color: answer.choice });
  if (!saved) return;
  Object.assign(list, saved);
  render();
}

async function deleteList(list) {
  const count = S.tasks.filter((t) => t.list === list.id).length;
  const newHome = S.lists.find((other) => other.id !== list.id);
  const body = count
    ? `Its ${count} task${count === 1 ? "" : "s"} will move to ${newHome.name}.`
    : "This list is empty.";
  if (!(await dialog({ title: `Delete “${list.name}”?`, body, confirmLabel: "Delete list", danger: true }))) return;
  if (!(await api("DELETE", "/api/lists/" + enc(list.id)))) return;
  await load();
  go("list:" + newHome.id);
}

// ---------- search, shortcuts and Make it yours ----------
let paletteAt = 0;
let paletteItems = [];

const closeNav = () => document.body.classList.remove("nav-open");

function openPalette() {
  closeNav();
  $("palette").classList.add("on");
  $("scrim").classList.add("on");
  $("palin").value = "";
  paletteAt = 0;
  drawPalette();
  $("palin").focus();
}

function closeOverlays() {
  for (const id of ["palette", "keys", "scrim"]) $(id).classList.remove("on");
}

function showShortcuts() {
  $("keys").classList.add("on");
  $("scrim").classList.add("on");
}

/** Open a task from search: go to a view that shows it, open it, and bring its row into sight. */
function reveal(t) {
  if (t.completed_at) go("done");
  else if (!visibleIds().includes(t.id)) go("list:" + t.list);
  openDetail(t.id);
  $("row-" + t.id)?.scrollIntoView({ block: "center" });
}

function drawPalette() {
  const query = $("palin").value.trim().toLowerCase();
  const commands = [
    ...VIEWS.map(([id, name, glyph]) => ({ glyph, label: "Go to " + name, run: () => go(id) })),
    ...S.lists.map((list) => ({ glyph: "layers", label: "Go to " + list.name, run: () => go("list:" + list.id) })),
    { glyph: "plus", label: "New task", run: () => focusQuickAdd() },
    { glyph: "plus", label: "New list", run: addList },
    { glyph: "trash", label: "Recently deleted", run: () => go("trash") },
    { glyph: "inbox", label: "Import tasks", run: () => ($("addrow").hidden && go("today"), importTasks($("importbtn"))) },
    { glyph: "wand", label: "Make it yours", run: () => makeItYours($("makeityours")) },
    !TOUCH.matches && { glyph: "keyboard", label: "Keyboard shortcuts", run: showShortcuts },
  ].filter((command) => command && (!query || command.label.toLowerCase().includes(query)));
  const everything = [...S.tasks, ...earlier.tasks.filter((t) => !task(t.id))];
  const matches = query
    ? everything
        .filter((t) => (t.title + " " + (t.notes || "")).toLowerCase().includes(query))
        .sort((a, b) => !!a.completed_at - !!b.completed_at)
        .slice(0, 12)
    : S.tasks.filter(isOpen).sort(byDue).slice(0, 5);
  const found = matches.map((t) => ({
    glyph: t.agent ? "sparkles" : t.completed_at ? "done" : "check",
    label: t.title,
    right: t.completed_at ? "Done" : t.due ? dueLabel(t.due)[0] : (listOf(t.list) || {}).name,
    done: !!t.completed_at,
    run: () => reveal(t),
  }));
  paletteItems = [...found, ...commands];
  paletteAt = Math.min(paletteAt, Math.max(0, paletteItems.length - 1));
  const choose = (item) => {
    closeOverlays();
    item.run();
  };
  const rows = paletteItems.flatMap((item, index) => {
    const heading =
      index === 0 && found.length ? (query ? "Tasks" : "Up next") : index === found.length ? "Commands" : null;
    const hover = () => {
      if (paletteAt === index) return;
      paletteAt = index;
      drawPalette();
    };
    return [
      heading && el("div", { class: "menu-label" }, heading),
      el(
        "div",
        {
          class: "pal-item" + (item.done ? " done" : ""),
          role: "option",
          "aria-selected": String(index === paletteAt),
          onmousemove: hover,
          onclick: () => choose(item),
        },
        icon(item.glyph),
        el("span", {}, item.label),
        item.right && el("span", { class: "r" }, item.right),
      ),
    ];
  });
  const nothing =
    !paletteItems.length &&
    el("div", { class: "pal-empty" }, `No matches. Press Enter to add “${$("palin").value.trim()}” as a task.`);
  $("pallist").replaceChildren(...[...rows, nothing].filter(Boolean));
  $("pallist").querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
}

// What "Make it yours" offers: each one drops a request into the chat box, ready to edit and send.
const IDEAS = [
  [
    "Add priorities",
    "In my To-do app, add a priority to each task (high, medium, low), show it on the task, and let me sort by it.",
  ],
  ["Add subtasks", "In my To-do app, let me add a checklist of subtasks to a task and tick them off one by one."],
  ["Send me a morning summary", "Every weekday at 8am, send me a short summary of what's due today in my To-do app."],
  ["Change how it looks", "Change how my To-do app looks: "],
  ["Something else", "In my To-do app, I'd like to "],
];

/** Put a request in the chat box, for the person to edit and send. */
function draftForAgent(text) {
  if (!shell()) return note(OUTSIDE_STUDIO);
  shell().draftText(text);
  toast("It's in your chat box. Edit it if you like, then send.");
}

function makeItYours(anchor) {
  if (PHONE.matches) closeNav();
  actionMenu(anchor, {
    heading: "Ask your agent to change this app",
    items: IDEAS.map(([label, text]) => ({ label, run: () => draftForAgent(text) })),
  });
}

// ---------- Import tasks ----------
// Where tasks already live. Each one is a request for the agent, which does the connecting and adds the tasks
// through this app's API with their source set, so the app itself holds no connection to any of them.
const importRequest = (find, from, original) =>
  `${find} Show me what you find, then add the ones I confirm to my To-do app, each marked as from ${from} with a link back to its ${original}. Skip anything already on my list.`;
const SOURCES = [
  ["Gmail", "mail", importRequest("Look through my recent Gmail for things I need to do.", "Gmail", "email")],
  [
    "Google Calendar",
    "calendar",
    importRequest(
      "Look at my Google Calendar for the next two weeks and find what I need to prepare for.",
      "Google Calendar",
      "event",
    ),
  ],
  ["Notion", "note", importRequest("Find the tasks assigned to me in Notion.", "Notion", "page")],
  [
    "Slack",
    "chat",
    importRequest("Look through my recent Slack messages for things people are waiting on me for.", "Slack", "message"),
  ],
  // The catch-all, last: another to-do app, a document, a pasted list. The agent asks where.
  [
    "Somewhere else",
    "more",
    "I want to import tasks into my To-do app from somewhere else. Ask me where they are now (another to-do app like Todoist, Asana or Trello, a document, or a list I paste in). Then show me what you find and add the ones I confirm, each marked with where it came from and a link back if there is one. Skip anything already on my list.",
  ],
];
const sourceGlyph = (label) => (SOURCES.find(([name]) => name === label) || [])[1] || "external";

const sourceButtons = () =>
  el(
    "div",
    { class: "sources" },
    SOURCES.map(([label, glyph, request]) =>
      el("button", { type: "button", "data-size": "small", onclick: () => draftForAgent(request) }, icon(glyph), label),
    ),
  );

function importTasks(anchor) {
  actionMenu(anchor, {
    heading: "Ask your agent to import tasks from",
    items: SOURCES.map(([label, glyph, request]) => ({ label, icon: glyph, run: () => draftForAgent(request) })),
  });
}

function focusQuickAdd() {
  if (["done", "agent", "trash"].includes(view)) go("today");
  $("quickin").focus();
}

// ---------- dragging a task to a new place, day or list ----------
/**
 * Where the dragged task would drop if let go over `target` at height `y`: the group, and the task it would
 * land before. Null where it cannot be dropped.
 */
function dropSpot(target, y) {
  const section = target instanceof Element ? target.closest("[data-group]") : null;
  const group = section && shownGroups[Number(section.dataset.group)];
  if (!group || !group.drop) return null;
  const over = target.closest(".row");
  const others = group.tasks.filter((t) => t.id !== dragging);
  if (over && over.dataset.id === dragging) return null;
  if (!over) return { section, group, others, before: null, over: null };
  const at = over.getBoundingClientRect();
  const after = y > at.top + at.height / 2;
  const index = others.findIndex((t) => t.id === over.dataset.id);
  return { section, group, others, over, after, before: others[index + (after ? 1 : 0)] || null };
}

function clearDropMarks() {
  document
    .querySelectorAll(".drop-before, .drop-after, .drop-into")
    .forEach((node) => node.classList.remove("drop-before", "drop-after", "drop-into"));
}

/** Draw the line that shows where the dragged task would land. */
function markDropSpot(spot) {
  clearDropMarks();
  if (!spot) return;
  if (spot.over) spot.over.classList.add(spot.after ? "drop-after" : "drop-before");
  else spot.section.classList.add("drop-into");
}

/** Put a task between two neighbours of a group: its order becomes the midpoint of theirs. */
function moveInto(t, group, others, before) {
  const index = before ? others.indexOf(before) : others.length;
  const [previous, next] = [others[index - 1], others[index]];
  const order =
    previous && next
      ? (previous.order + next.order) / 2
      : previous
        ? previous.order + 1
        : next
          ? next.order - 1
          : t.order;
  const changes = Object.fromEntries(
    Object.entries({ ...group.drop, order }).filter(([key, value]) => t[key] !== value),
  );
  if (Object.keys(changes).length) patch(t, changes);
}

function watchDragging() {
  const content = $("content");
  content.addEventListener("dragstart", (e) => {
    const dragged = e.target.closest?.(".row[draggable]");
    if (!dragged) return;
    dragging = dragged.dataset.id;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragging);
    requestAnimationFrame(() => dragged.classList.add("dragging"));
  });
  content.addEventListener("dragover", (e) => {
    const spot = dragging && dropSpot(e.target, e.clientY);
    markDropSpot(spot);
    if (!spot) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  });
  content.addEventListener("drop", (e) => {
    const spot = dragging && dropSpot(e.target, e.clientY);
    const dragged = dragging && task(dragging);
    clearDropMarks();
    dragging = null;
    if (!spot || !dragged) return;
    e.preventDefault();
    moveInto(dragged, spot.group, spot.others, spot.before);
  });
  content.addEventListener("dragend", () => {
    dragging = null;
    clearDropMarks();
    render();
  });
}

/**
 * The finger's way to drag: press and hold a task until it lifts, move it, let go. A touch screen has no drag
 * of its own that works everywhere, so this follows the finger itself and lands the task with the same rules.
 */
function watchTouchDragging() {
  const content = $("content");
  const scroller = $("scroller");
  let hold = null; // the timer of a press that has not lasted long enough yet
  let down = null; // where that press began
  let lifted = null; // { row, ghost }: the task being moved, once the press has lasted
  let finger = null; // where the finger is now
  let spot = null; // where the task would land
  let creeping = 0; // the frame request that scrolls the list while the finger is near its edge

  const mark = () => {
    spot = dropSpot(document.elementFromPoint(finger.x, finger.y), finger.y);
    markDropSpot(spot);
  };
  const creep = () => {
    if (!lifted) return;
    const box = scroller.getBoundingClientRect();
    const by = finger.y < box.top + 56 ? -8 : finger.y > box.bottom - 56 ? 8 : 0;
    if (by) {
      scroller.scrollTop += by;
      mark();
    }
    creeping = requestAnimationFrame(creep);
  };
  const lift = (row) => {
    dragging = row.dataset.id;
    const ghost = el("div", { class: "dragghost" }, task(dragging).title);
    document.body.append(ghost);
    lifted = { row, ghost };
    row.classList.add("dragging");
    follow();
    navigator.vibrate?.(10);
    creeping = requestAnimationFrame(creep);
  };
  const follow = () => {
    lifted.ghost.style.transform = `translate(${finger.x}px, ${finger.y}px) translate(-50%, -150%)`;
  };
  const letGo = (drop) => {
    clearTimeout(hold);
    hold = null;
    if (!lifted) return false;
    cancelAnimationFrame(creeping);
    const dragged = task(dragging);
    const landing = drop ? spot : null;
    lifted.ghost.remove();
    lifted.row.classList.remove("dragging");
    lifted = null;
    spot = null;
    dragging = null;
    clearDropMarks();
    if (landing && dragged) moveInto(dragged, landing.group, landing.others, landing.before);
    return true;
  };

  content.addEventListener(
    "touchstart",
    (e) => {
      letGo(false);
      const row = e.touches.length === 1 && e.target.closest(".row[data-movable]");
      if (!row || e.target.closest("button, a")) return;
      down = finger = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      hold = setTimeout(() => {
        hold = null;
        if (row.isConnected) lift(row);
      }, 400);
    },
    { passive: true },
  );
  content.addEventListener(
    "touchmove",
    (e) => {
      finger = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      if (!lifted) {
        // The finger moved before the press had lasted: it is scrolling the list, not picking a task up.
        if (hold && Math.hypot(finger.x - down.x, finger.y - down.y) > 8) {
          clearTimeout(hold);
          hold = null;
        }
        return;
      }
      e.preventDefault(); // the list holds still under a task being moved
      follow();
      mark();
    },
    { passive: false },
  );
  content.addEventListener("touchend", (e) => {
    // Letting go of a lifted task is not also a tap on it.
    if (letGo(true) && e.cancelable) e.preventDefault();
  });
  content.addEventListener("touchcancel", () => letGo(false));
  // Pressing and holding is a drag here, not a request for the browser's own menu.
  content.addEventListener("contextmenu", (e) => (lifted || hold) && e.preventDefault());
}

/** The keyboard's way to reorder: move the selected task one place up or down within its group. */
function nudge(t, by) {
  const group = shownGroups.find((candidate) => candidate.drop && candidate.tasks.some((other) => other.id === t.id));
  if (!group) return;
  const index = group.tasks.findIndex((other) => other.id === t.id);
  const target = index + by;
  if (target < 0 || target >= group.tasks.length) return;
  const others = group.tasks.filter((other) => other.id !== t.id);
  moveInto(t, group, others, others[target] || null);
}

// ---------- the keyboard ----------
function moveSelection(by) {
  const ids = visibleIds().filter((id) => !leaving.has(id));
  if (!ids.length) return;
  const index = ids.indexOf(selected);
  selected = ids[index < 0 ? (by > 0 ? 0 : ids.length - 1) : Math.max(0, Math.min(ids.length - 1, index + by))];
  if (openId) openDetail(selected);
  else drawMain();
  $("row-" + selected)?.scrollIntoView({ block: "nearest" });
}

function onKey(e) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    return $("palette").classList.contains("on") ? closeOverlays() : openPalette();
  }
  // A key a menu, calendar or dialog already handled is theirs (the calendar redraws, so its target may be gone).
  if (e.defaultPrevented || openPopover() || document.querySelector(".dialog-scrim")) return;
  const target = e.target instanceof Element ? e.target : document.body;
  const typing = target.closest("input, textarea, [contenteditable]");
  if (!typing && target.closest("button, a") && (e.key === " " || e.key === "Enter")) return;
  if (e.key === "Escape") {
    if ($("palette").classList.contains("on") || $("keys").classList.contains("on")) return closeOverlays();
    if (typing) return typing.blur();
    if (openId) return closeDetail();
    selected = null;
    return drawMain();
  }
  if (typing || e.metaKey || e.ctrlKey) return;
  const t = selected && view !== "trash" ? task(selected) : null;
  const key = e.key;
  if (e.altKey) {
    if (t && (key === "ArrowUp" || key === "ArrowDown")) {
      e.preventDefault();
      nudge(t, key === "ArrowUp" ? -1 : 1);
    }
    return;
  }
  if (key === "n" || key === "c") {
    e.preventDefault();
    focusQuickAdd();
  } else if (key === "/") {
    e.preventDefault();
    openPalette();
  } else if (key === "?") showShortcuts();
  else if (key === "j" || key === "ArrowDown") {
    e.preventDefault();
    moveSelection(1);
  } else if (key === "k" || key === "ArrowUp") {
    e.preventDefault();
    moveSelection(-1);
  } else if (["1", "2", "3", "4", "5"].includes(key)) go(VIEWS[Number(key) - 1][0]);
  else if (!t) return;
  else if (key === "Enter") {
    e.preventDefault();
    openDetail(t.id);
  } else if (key === "x" || key === " ") {
    e.preventDefault();
    toggleDone(t, document.querySelector(`#row-${CSS.escape(t.id)} .check`));
  } else if (key === "d" && isOpen(t)) {
    e.preventDefault();
    t.agent ? openDetail(t.id) : handOffTask(t, "");
  } else if (key === "t") patch(t, { due: addDays(0) });
  else if (key === "m") patch(t, { due: addDays(1) });
  else if (key === "Backspace" || key === "Delete") removeTask(t);
}

// ---------- start ----------
mountIcons();
// A phone's field is too narrow for the long example.
// Short, because on a phone the field shares its line with Import tasks.
if (PHONE.matches) $("quickin").placeholder = "Add a task";
document
  .querySelectorAll("[data-mod]")
  .forEach(
    (key) => (key.textContent = [COMMAND_KEY, key.dataset.mod].filter(Boolean).join(COMMAND_KEY === "⌘" ? "" : " ")),
  );
$("quickin").addEventListener("input", () => {
  if (!$("quickin").value) ignored = new Set();
  drawPills();
});
$("quickin").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing) {
    e.preventDefault();
    quickAdd();
  } else if (e.key === "Escape") {
    $("quickin").value = "";
    drawPills();
    $("quickin").blur();
  }
});
$("palin").addEventListener("input", () => {
  paletteAt = 0;
  drawPalette();
});
$("palin").addEventListener("keydown", (e) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step) {
    e.preventDefault();
    paletteAt = Math.max(0, Math.min(paletteItems.length - 1, paletteAt + step));
    drawPalette();
  } else if (e.key === "Enter") {
    e.preventDefault();
    const typed = $("palin").value.trim();
    const item = paletteItems[paletteAt];
    closeOverlays();
    if (item) item.run();
    else if (typed) {
      $("quickin").value = typed;
      quickAdd();
    }
  } else if (e.key === "Escape") closeOverlays();
});
// The add button a touch screen shows beside what is being typed. It must not take the focus, or the on-screen
// keyboard would drop between one task and the next.
$("quickgo").addEventListener("pointerdown", (e) => e.preventDefault());
$("quickgo").addEventListener("click", () => {
  quickAdd();
  $("quickin").focus();
});
$("importbtn").addEventListener("click", (e) => importTasks(e.currentTarget));
$("makeityours").addEventListener("click", (e) => makeItYours(e.currentTarget));
$("addlist").addEventListener("click", addList);
$("scrim").addEventListener("click", closeOverlays);
$("palcancel").addEventListener("click", closeOverlays);
$("opensearch").addEventListener("click", openPalette);
$("menutoggle").addEventListener("click", () => document.body.classList.toggle("nav-open"));
document
  .querySelector("main")
  .addEventListener("click", (e) => !e.target.closest("#menutoggle") && document.body.classList.remove("nav-open"));
document.addEventListener("keydown", onKey);
document.addEventListener("visibilitychange", () => !document.hidden && load());
watchDragging();
watchTouchDragging();

// The agent reports from its own chat, and any chat can add a task, so keep the list current while the window
// shows: often while an agent is at work, less often otherwise. An unchanged list costs one tiny request.
async function keepCurrent() {
  if (!document.hidden && !dragging) await load();
  setTimeout(keepCurrent, S.tasks.some(agentActive) ? 3000 : 10000);
}
keepCurrent();
// Once a minute: midnight moves tasks from Upcoming to Today, and a quiet hand-off earns its nudge.
let drawnDay = localDay();
setInterval(() => {
  if (localDay() === drawnDay && !S.tasks.some(agentActive)) return;
  drawnDay = localDay();
  if (!dragging) render();
}, 60000);
