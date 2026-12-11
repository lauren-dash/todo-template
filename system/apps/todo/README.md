# To-do

A simple to-do list, built as a starting point for your own. Its headline feature is **Do it for me**: one
click hands a task to your agent, which does it in your chat and reports its progress back onto the task
(working, needs you, done, or couldn't finish).

## What it does

- **Quick add** reads plain language: `Water the plants every monday #personal` sets the repeat, the first due
  day and the list. Each thing it recognises shows as a pill; a pill's x keeps the words as text instead.
- **Views**: Today (with overdue, and what your agent finished today), Upcoming (the next seven days, then
  later), All tasks (by list), Agent (what your agent is doing), Done (the last 30 days, with earlier on
  request), and one view per list.
- **Repeating tasks**: daily, weekdays, weekly, monthly, yearly. Checking one off leaves the next one.
- **Order**: drag a task to a new place, onto another day in Upcoming, or into another list in All tasks.
  Alt+Up and Alt+Down do the same from the keyboard; on a touch screen, press and hold a task, then move it.
- **Recently deleted**: a deleted task is kept for 30 days and can be restored (from Done, or with Undo).
- **Import tasks**: beside the add field. Pick where your tasks live now (Gmail, Google Calendar, Notion, Slack,
  or somewhere else) and a request lands in your chat box; your agent connects the account, shows what it
  found, and adds what you confirm. The app holds no connection of its own: the agent adds tasks through the
  API with a `source` (the place's name and a link back), which shows on the task and in its panel.
- **Make it yours**: the filled button at the foot of the sidebar. A menu of ideas that drop a request into
  your chat box, for your agent to change the app.
- **A first run that teaches**: example tasks an agent can finish with nothing connected, a banner that offers
  to try one, and, once the app holds no open task, a starter page in place of a blank list.
- **Keyboard**: N new task, Cmd/Ctrl-K or / search and commands, J/K move, X complete, D do it for me, Enter
  open, T/M due today/tomorrow, Alt+Up/Down reorder, Backspace delete, 1-5 views, ? shortcuts.

## How it is put together

| File | What it holds |
|---|---|
| `src/todo/models.py` | What a task and a list are, and what each API call sends and answers |
| `src/todo/store.py` | The data and its rules: repeats, ordering, the recently deleted, the daily backup |
| `src/todo/handoff.py` | What "Do it for me" tells the agent: the chat message and the brief it reads next |
| `src/todo/runner.py` | The routes |
| `src/todo/assets/page.html` | The page's frame |
| `src/todo/assets/app.js` | What each view shows and what every click and key does |
| `src/todo/assets/quickadd.js` | Reading dates, repeats and lists out of a typed line |
| `src/todo/assets/kit.js` | Reusable pieces: dropdown, calendar, dialog, menu, tooltip, toast |
| `src/todo/assets/dates.js` | Day helpers |
| `src/todo/assets/app.css` | The styles, drawn from `tokens.css` |
| `src/todo/assets/tokens.css` | The Workspace design system's tokens, unedited from the spec |

To add a property to tasks (a priority, say): add a field with a default to `Task` in `models.py`, let `NewTask`
and `TaskEdit` carry it, apply it in `store.py`, and draw it in `app.js`. `runner_test.py` shows how each
behaviour is checked.

## Look

Before changing how anything looks, open the spec (`SPEC.md` and `components.css` in the design-spec archive
the tokens came from) and use its component: its sizes, spacing, radius and text role. `app.css` should hold no
size the spec does not name.

The Workspace design system (light only). Every colour, size, radius and shadow in `app.css` is one of the
tokens in `tokens.css`; main actions take the primary, which is black here: the one edit to the spec's tokens
is the primary's key (the spec's default is Courage, #492222). Text is set in the system fonts (SF
Pro on a Mac, SF Mono for keys), overriding the spec's ABC Diatype. Two things the spec has no token for: the
list dots (step 8 of its lightness ladder at fixed hues) and the round task checkbox. One thing it departs from
on purpose: a chosen chip and selected text take a neutral fill, not the spec's `fill-selected`.

## On a phone

The same page adapts; there is no second app. Three blocks at the end of `app.css` do it:

- **Narrow windows** (under 1100px): the sidebar tucks away while a task is open.
- **Phones** (under 760px wide, or a phone on its side): one column. The sidebar slides in over the list, a
  task opens as a page of its own with a back button, and menus and the calendar rise from the bottom edge as
  sheets.
- **Touch screens** (`pointer: coarse`): the spec's touch mode and nothing else. Every target is 44px (its
  `touch` size); text, icons, badges and spacing stay as the spec sets them. A control that must stay small
  (the task circle, a pill's x) keeps its size and gets an unseen ring that takes the tap. Keyboard hints are
  hidden.

Hover effects sit in `@media (hover: hover)`, so a tap never leaves one stuck on. In the scripts, `TOUCH` and
`PHONE` (from `kit.js`) mark the few places a finger needs its own way: press and hold to reorder, and the
sparkle on a task, which opens the task at its Start button on a touch screen instead of starting the agent at
once, because a thumb scrolling past can land on it.

## Data

Everything lives under `data/.apps/todo/` (or `TODO_DATA_DIR`): `tasks.json` (every task: open, done and
recently deleted) and `lists.json`. The first run writes two lists and a few example tasks, which "Clear
examples" removes. Before each day's first change the previous file is kept as `tasks.backup.json`.

## For agents

The app describes its API at `/api/schema`. The short version:

- Add a task: `POST /api/tasks` with `{"title": "Buy milk"}`; `list` (an id or a name), `due` (YYYY-MM-DD),
  `notes` and `repeat` are optional.
- Everything open: `GET /api/state`. Complete: `POST /api/tasks/<id>/complete`.
- Doing a handed-off task: read `GET /api/tasks/<id>/brief`, then report to `POST /api/tasks/<id>/agent` with
  `status` (`working`, `needs_you`, `done`, `failed`), a one-line `text` and your `chat` id, as form fields or
  JSON. `done` also checks the task off.
