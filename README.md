<p align="center">
  <img alt="To-do" src="template.svg" width="480">
</p>

# To-do

<p align="center">
  <a href="https://studio.imbue.com/open?git_url=https://github.com/lauren-dash/todo-template"><img alt="Open in Imbue Studio" height="64" src="https://img.shields.io/badge/Open%20in%20Imbue%20Studio-D8D1C0?style=for-the-badge"></a>
</p>

Didn't work? Create a Studio workspace and paste this to your agent:
` /use-template https://github.com/lauren-dash/todo-template`

## Why you care

Most to-do lists only remind you of work. This one can hand a task straight to your Studio agent and show you how it is going, and it pulls in the to-dos scattered across your email, calendar and chat so they live in one place, each with a link back to where it came from.

## How to use it

Open the **To-do** window on your desktop (it also works on a phone).

- **Add a task** by typing a plain line: `Call the dentist friday`, `Water the plants every monday #personal`. Dates, repeats and lists are picked up as you type.
- **Do it for me**: click the sparkle on a task (or press D). A short message lands in your chat, your agent does the task, and the task shows its status: working, needs you, done, or couldn't finish.
- **Import tasks**: beside the add field. Pick Gmail, Google Calendar, Notion, Slack or somewhere else; your agent connects that account, shows what it found, and adds what you confirm, each with a link back.
- **Make it yours**: at the foot of the sidebar. Pick an idea and a request to change the app drops into your chat.
- **Views**: Today, Upcoming, All tasks, Agent, Done, and one per list. Drag tasks (or Alt+Up/Down) to reorder or move them between days and lists. Deleted tasks stay restorable for 30 days.
- **Keyboard**: N new task, Cmd/Ctrl-K search, J/K move, X complete, ? for the rest.

The first run fills in a few example tasks your agent can finish with nothing connected; "Clear examples" removes them.

Agents and scripts can use it too: the API is described at `/api/schema` (for example `POST /api/tasks` with `{"title": "Buy milk"}`).

## Ideas for making it yours

- Add a priority or an estimate to tasks and sort the Today view by it.
- Have your agent run a morning routine that imports new to-dos from your inbox and calendar every day.
- Add a weekly review view that shows what got done and what kept slipping.
- Let Do it for me hand some lists (say, Errands) to your agent automatically.
- Restyle it with your own colors and type.

## What this is

This repository is a published **Imbue Studio template**: a clean, bootable
snapshot of what an agent built, ready to adapt into your own. It is NOT the
generic workspace template -- it is this specific project.

[`template.md`](template.md) is the full manifest -- what it is, how it
works, what it needs to run, and what to adapt -- with the
machine-readable half (recipe, requirements, and the environment it needs
installed) in [`template.toml`](template.toml).
