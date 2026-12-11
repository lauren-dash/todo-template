"""The to-do list's data: every task and list, kept as two JSON files under ``DATA_DIR``.

``tasks.json`` holds every task (open, done and recently deleted) and ``lists.json`` the lists. Each change is one
read-modify-write under a lock, written to a scratch file and moved into place, so a crash never leaves half a
file. Before the first change of a day the previous file is kept as ``tasks.backup.json``, so a damaged file has a
recent good copy beside it.

Rules that live here rather than in the page, so an agent using the API gets them too:

- A repeating task that is checked off leaves its next occurrence behind (``next_due``).
- A deleted task is kept for ``TRASH_DAYS`` and can be restored until then.
- An example task from the first run stays an example (and is cleared with the others) until its title or notes
  are rewritten: trying things out on it, like completing it or handing it off, does not make it the person's own.
"""

import calendar
import datetime
import json
import os
import re
import shutil
import threading
import tomllib
import uuid
from collections.abc import Sequence
from pathlib import Path
from typing import Final

from imbue.imbue_common.frozen_model import FrozenModel
from pydantic import ValidationError

from todo.models import (
    LIST_COLORS,
    AgentState,
    AgentStatus,
    AgentUpdate,
    ListColor,
    Repeat,
    Source,
    StateResponse,
    Task,
    TaskEdit,
    TaskList,
)

# Persistent state for this app lives under DATA_DIR. It defaults to ``data/.apps/todo/`` but is overridable via
# the ``TODO_DATA_DIR`` env var, so a throwaway instance can run against a *copy* of the data while editing (see
# the update-app skill). Always read and write state through it.
DATA_DIR = Path(os.environ.get("TODO_DATA_DIR", "data/.apps/todo"))
# The workspace's list of running apps (relative to the repo root the service runs from). The chat app's address is
# looked up in it, so a handed-off task can link to the chat its agent is working in.
APP_REGISTRY = Path("data/.state/apps.toml")

# Finished tasks older than this are left out of the page's regular load and fetched only when asked for.
DONE_WINDOW_DAYS: Final[int] = 30
TRASH_DAYS: Final[int] = 30
MAX_TEXT_LENGTH: Final[int] = 2000
MAX_AGENT_UPDATES: Final[int] = 50
TASK_ID_PATTERN: Final[re.Pattern[str]] = re.compile(r"t-[0-9a-f]{12}")
CHAT_ID_PATTERN: Final[re.Pattern[str]] = re.compile(r"[A-Za-z0-9_-]{1,80}")
DEFAULT_LISTS: Final[tuple[TaskList, ...]] = (
    TaskList(id="personal", name="Personal", color="green"),
    TaskList(id="work", name="Work", color="blue"),
)

_lock = threading.Lock()


class TodoError(Exception):
    """Base of every error the store raises."""


class NotFoundError(TodoError, LookupError):
    """No task or list has that id."""


class RefusedError(TodoError, ValueError):
    """A change the app refuses; its text is shown to whoever asked."""


class StoreDamagedError(TodoError, RuntimeError):
    """A data file that cannot be read as what it should hold."""


def now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _days_ago(days: int) -> str:
    return (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=days)).isoformat()


def _new_task_id() -> str:
    return "t-" + uuid.uuid4().hex[:12]


# ---------- reading and writing the files ----------


def _tasks_file() -> Path:
    return DATA_DIR / "tasks.json"


def _lists_file() -> Path:
    return DATA_DIR / "lists.json"


def revision() -> str:
    """A stamp that changes whenever either file does: a page already holding it has nothing new to fetch."""
    stamps = []
    for path in (_tasks_file(), _lists_file()):
        try:
            stamps.append(str(path.stat().st_mtime_ns))
        except FileNotFoundError:
            stamps.append("0")
    return "-".join(stamps)


def _read(path: Path) -> list[object] | None:
    try:
        records = json.loads(path.read_text())
    except FileNotFoundError:
        return None
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise StoreDamagedError(f"{path.name} is not readable: {error}") from error
    if not isinstance(records, list):
        raise StoreDamagedError(f"{path.name} should hold a list")
    return records


def _keep_daily_backup(path: Path) -> None:
    """Before a day's first change, keep the file as it was beside it (``tasks.backup.json``)."""
    backup = path.with_suffix(".backup.json")
    if not path.exists():
        return
    if backup.exists() and datetime.date.fromtimestamp(backup.stat().st_mtime) == datetime.date.today():
        return
    shutil.copyfile(path, backup)


def _write(path: Path, records: Sequence[FrozenModel]) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    _keep_daily_backup(path)
    scratch = path.with_suffix(".tmp")
    scratch.write_text(json.dumps([record.model_dump(mode="json") for record in records], indent=1, ensure_ascii=False))
    scratch.replace(path)


def _task_from(record: object, position: int) -> Task:
    """A saved task, tolerant of a file written by an older version: unknown properties are dropped, and a task
    saved before tasks had an order keeps the place it had in the file."""
    if not isinstance(record, dict):
        raise StoreDamagedError("tasks.json holds something that is not a task")
    known = {key: value for key, value in record.items() if key in Task.model_fields}
    known.setdefault("order", float(position))
    agent = known.get("agent")
    if isinstance(agent, dict):
        known["agent"] = {key: value for key, value in agent.items() if key in AgentState.model_fields}
    return Task.model_validate(known)


def _load(today: datetime.date | None = None) -> tuple[list[Task], list[TaskList]]:
    """Every task and list. The very first run writes the two default lists and a few example tasks."""
    try:
        saved_lists = _read(_lists_file())
        if saved_lists is None:
            lists = list(DEFAULT_LISTS)
            _write(_lists_file(), lists)
        else:
            lists = [TaskList.model_validate(record) for record in saved_lists]
        saved_tasks = _read(_tasks_file())
        if saved_tasks is None:
            tasks = sample_tasks(today or datetime.date.today())
            _write(_tasks_file(), tasks)
        else:
            tasks = [_task_from(record, position) for position, record in enumerate(saved_tasks)]
    except ValidationError as error:
        raise StoreDamagedError(f"a saved task or list is not in the shape the app expects: {error.errors()[0]['msg']}") from error
    return tasks, lists


def _save(tasks: list[Task]) -> None:
    """Write the tasks, dropping the ones deleted longer ago than the trash keeps them."""
    oldest_kept = _days_ago(TRASH_DAYS)
    _write(_tasks_file(), [task for task in tasks if task.deleted_at is None or task.deleted_at >= oldest_kept])


def sample_tasks(today: datetime.date) -> list[Task]:
    """A first-run list that shows what the app does: things an agent can take, a repeating task, one with no date."""

    def day(offset: int) -> str:
        return (today + datetime.timedelta(days=offset)).isoformat()

    rows: list[tuple[str, str, str | None, str, Repeat | None]] = [
        # The first one is what "Try it" opens: an agent finishes it with nothing connected and nothing to ask.
        ("Find three standing desks under $500", "personal", day(0), "Sit-stand, at least 48 inches wide. Link to each.", None),
        ("Draft a two-day team offsite agenda", "work", day(0), "A mix of planning and something fun.", None),
        ("Pick up the dry cleaning", "personal", day(0), "Ticket is in the hall drawer. They close at 6.", None),
        ("Compare three project trackers for a small team", "work", day(1), "", None),
        ("Book a table for Friday dinner, 4 people", "personal", day(2), "Somewhere quiet, around 7:30pm.", None),
        ("Call mom", "personal", day(3), "", "weekly"),
        ("Sort out the hall closet", "personal", None, "", None),
    ]
    created = now()
    return [
        Task(id=_new_task_id(), title=title, list=list_id, due=due, notes=notes, repeat=repeat, order=float(position),
             created=created, sample=True)
        for position, (title, list_id, due, notes, repeat) in enumerate(rows, start=1)
    ]


# ---------- checking what a caller sent ----------


def _find(tasks: list[Task], task_id: str) -> int:
    for position, task in enumerate(tasks):
        if task.id == task_id:
            return position
    raise NotFoundError("No task with that id.")


def _clean_title(title: str) -> str:
    cleaned = " ".join(title.split())
    if not cleaned:
        raise RefusedError("A task needs a title.")
    return cleaned[:MAX_TEXT_LENGTH]


def _clean_due(due: str | None) -> str | None:
    if not due:
        return None
    try:
        return datetime.date.fromisoformat(due).isoformat()
    except ValueError as error:
        raise RefusedError("Dates look like 2026-12-31.") from error


def _list_id(lists: list[TaskList], reference: str | None) -> str:
    """The id of the list ``reference`` names, by id or (ignoring case) by name; the first list for none."""
    if reference is None:
        return lists[0].id
    wanted = reference.strip().lower()
    for candidate in lists:
        if candidate.id == reference or candidate.name.lower() == wanted:
            return candidate.id
    raise RefusedError("That list doesn't exist.")


def _clean_name(name: str) -> str:
    cleaned = " ".join(name.split())
    if not cleaned:
        raise RefusedError("A list needs a name.")
    return cleaned[:80]


def _day(day: str | None) -> datetime.date:
    """The person's own date when the page sent a believable one, else the machine's."""
    machine_day = datetime.date.today()
    if day:
        try:
            claimed = datetime.date.fromisoformat(day)
        except ValueError:
            return machine_day
        if abs((claimed - machine_day).days) <= 1:
            return claimed
    return machine_day


# ---------- repeating tasks ----------


def _add_months(day: datetime.date, months: int) -> datetime.date:
    year, month_index = divmod(day.year * 12 + day.month - 1 + months, 12)
    return datetime.date(year, month_index + 1, min(day.day, calendar.monthrange(year, month_index + 1)[1]))


def next_due(due: datetime.date | None, repeat: Repeat, today: datetime.date) -> datetime.date:
    """The next day a repeating task falls on: the first one after both its due day and today.

    A weekly, monthly or yearly task keeps its own weekday or day of the month however late it was done; a task
    with no due day counts from today.
    """
    start = due or today
    if repeat == "daily":
        return max(start, today) + datetime.timedelta(days=1)
    if repeat == "weekdays":
        following = max(start, today) + datetime.timedelta(days=1)
        return following + datetime.timedelta(days={5: 2, 6: 1}.get(following.weekday(), 0))
    if repeat == "weekly":
        weeks = max(1, (today - start).days // 7 + 1)
        return start + datetime.timedelta(weeks=weeks)
    step = 12 if repeat == "yearly" else 1
    steps = max(1, ((today.year - start.year) * 12 + today.month - start.month) // step)
    following = _add_months(start, steps * step)
    return following if following > today else _add_months(start, (steps + 1) * step)


def _complete(tasks: list[Task], position: int, today: datetime.date) -> Task | None:
    """Check ``tasks[position]`` off in place. A repeating task leaves its next occurrence behind, which is answered."""
    task = tasks[position]
    if task.completed_at is not None:
        return None
    follow_up = None
    if task.repeat is not None:
        due = datetime.date.fromisoformat(task.due) if task.due else None
        follow_up = task.model_copy(
            update={
                "id": _new_task_id(),
                "due": next_due(due, task.repeat, today).isoformat(),
                "created": now(),
                "agent": None,
            }
        )
        tasks.append(follow_up)
    tasks[position] = task.model_copy(
        update={"completed_at": now(), "next_id": follow_up.id if follow_up else None}
    )
    return follow_up


def _reopen(tasks: list[Task], position: int) -> None:
    """Bring ``tasks[position]`` back. The occurrence it left behind is taken back with it, unless someone has
    since completed that one or handed it to an agent."""
    task = tasks[position]
    tasks[position] = task.model_copy(update={"completed_at": None, "next_id": None})
    if task.next_id is not None:
        tasks[:] = [
            other for other in tasks if other.id != task.next_id or other.completed_at is not None or other.agent is not None
        ]


# ---------- what the routes call ----------


def snapshot(day: str | None) -> StateResponse:
    """Every open task, the tasks finished in the last ``DONE_WINDOW_DAYS``, and the lists."""
    with _lock:
        tasks, lists = _load(_day(day))
        stamp = revision()
    kept = [task for task in tasks if task.deleted_at is None]
    oldest_shown = _days_ago(DONE_WINDOW_DAYS)
    shown = [task for task in kept if task.completed_at is None or task.completed_at >= oldest_shown]
    return StateResponse(
        revision=stamp, tasks=tuple(shown), lists=tuple(lists), older_done=len(kept) - len(shown), deleted=len(tasks) - len(kept)
    )


def done_before(before: str | None, limit: int) -> tuple[list[Task], bool]:
    """Up to ``limit`` finished tasks completed before ``before`` (any, for none), newest first, and whether more remain."""
    with _lock:
        tasks, _ = _load()
    done = sorted(
        (task for task in tasks if task.completed_at and not task.deleted_at and (before is None or task.completed_at < before)),
        key=lambda task: task.completed_at or "",
        reverse=True,
    )
    return done[:limit], len(done) > limit


def deleted_tasks() -> list[Task]:
    """The recently deleted tasks, most recently deleted first."""
    with _lock:
        tasks, _ = _load()
    return sorted((task for task in tasks if task.deleted_at), key=lambda task: task.deleted_at or "", reverse=True)


def get_task(task_id: str) -> tuple[Task, list[TaskList]]:
    with _lock:
        tasks, lists = _load()
    return tasks[_find(tasks, task_id)], lists


def add_task(title: str, list_reference: str | None, due: str | None, notes: str, repeat: Repeat | None, task_id: str | None, source: Source | None = None) -> Task:
    """Add a task at the end of its list."""
    with _lock:
        tasks, lists = _load()
        if task_id is None or not TASK_ID_PATTERN.fullmatch(task_id):
            task_id = _new_task_id()
        if any(task.id == task_id for task in tasks):
            raise RefusedError("That task already exists.")
        task = Task(
            id=task_id,
            title=_clean_title(title),
            notes=notes.strip()[:MAX_TEXT_LENGTH],
            list=_list_id(lists, list_reference),
            due=_clean_due(due),
            repeat=repeat,
            order=max((other.order for other in tasks), default=0) + 1,
            created=now(),
            source=source,
        )
        tasks.append(task)
        _save(tasks)
    return task


def edit_task(task_id: str, edit: TaskEdit) -> Task:
    """Change the properties ``edit`` names; a property it leaves out stays as it is."""
    sent = edit.model_fields_set
    with _lock:
        tasks, lists = _load()
        position = _find(tasks, task_id)
        changes: dict[str, object] = {}
        if "title" in sent:
            changes["title"] = _clean_title(edit.title or "")
        if "notes" in sent:
            changes["notes"] = (edit.notes or "").strip()[:MAX_TEXT_LENGTH]
        if changes:
            # Rewritten, an example task is the person's own.
            changes["sample"] = False
        if "list" in sent:
            changes["list"] = _list_id(lists, edit.list)
        if "due" in sent:
            changes["due"] = _clean_due(edit.due)
        if "repeat" in sent:
            changes["repeat"] = edit.repeat
        if "order" in sent and edit.order is not None:
            changes["order"] = edit.order
        tasks[position] = tasks[position].model_copy(update=changes)
        _save(tasks)
        return tasks[position]


def _change(task_id: str, changes: dict[str, object]) -> Task:
    with _lock:
        tasks, _ = _load()
        position = _find(tasks, task_id)
        tasks[position] = tasks[position].model_copy(update=changes)
        _save(tasks)
        return tasks[position]


def delete_task(task_id: str) -> Task:
    """Move a task to the recently deleted, where it is kept for ``TRASH_DAYS``."""
    return _change(task_id, {"deleted_at": now()})


def restore_task(task_id: str) -> Task:
    """Bring a deleted task back as it was."""
    return _change(task_id, {"deleted_at": None})


def clear_samples() -> list[str]:
    """Move every example task, open or finished, to the recently deleted; answers their ids."""
    with _lock:
        tasks, _ = _load()
        at = now()
        cleared = [task.id for task in tasks if task.sample and task.deleted_at is None]
        tasks[:] = [task.model_copy(update={"deleted_at": at}) if task.id in cleared else task for task in tasks]
        if cleared:
            _save(tasks)
    return cleared


def set_done(task_id: str, done: bool, day: str | None) -> tuple[Task, Task | None]:
    """Check a task off or bring it back; answers the task and, for a repeating task checked off, its next occurrence."""
    with _lock:
        tasks, _ = _load()
        position = _find(tasks, task_id)
        follow_up = None
        if done:
            follow_up = _complete(tasks, position, _day(day))
        elif tasks[position].completed_at is not None:
            _reopen(tasks, position)
        _save(tasks)
        return tasks[_find(tasks, task_id)], follow_up


def hand_off(task_id: str, note: str) -> tuple[Task, list[TaskList]]:
    """Mark a task as handed to an agent, with the person's instructions."""
    at = now()
    agent = AgentState(
        status="queued",
        note=note.strip()[:MAX_TEXT_LENGTH],
        started_at=at,
        updated_at=at,
        updates=(AgentUpdate(at=at, status="queued", text="Handed off to your agent."),),
    )
    with _lock:
        tasks, lists = _load()
        position = _find(tasks, task_id)
        tasks[position] = tasks[position].model_copy(update={"agent": agent})
        _save(tasks)
        return tasks[position], lists


def _chat_app_url() -> str | None:
    """Where the workspace's chat app listens, or None when the workspace has none."""
    try:
        registry = tomllib.loads(APP_REGISTRY.read_text())
    except (FileNotFoundError, tomllib.TOMLDecodeError):
        return None
    for row in registry.get("apps", []):
        if row.get("name") == "chat" and row.get("url"):
            return str(row["url"]).rstrip("/")
    return None


def chat_url(chat_id: str | None) -> str | None:
    """The address of one chat's page, which the workspace opens as that chat's window."""
    if not chat_id or not CHAT_ID_PATTERN.fullmatch(chat_id):
        return None
    base = _chat_app_url()
    return f"{base}/?chat={chat_id}" if base else None


def agent_report(task_id: str, status: AgentStatus, text: str, chat_id: str | None) -> Task:
    """Record what the agent says about a task; ``done`` also checks the task off."""
    with _lock:
        tasks, _ = _load()
        position = _find(tasks, task_id)
        at = now()
        before = tasks[position].agent or AgentState(status=status, started_at=at, updated_at=at)
        updates = (*before.updates, AgentUpdate(at=at, status=status, text=text.strip()[:MAX_TEXT_LENGTH]))
        agent = before.model_copy(
            update={
                "status": status,
                "updated_at": at,
                "chat_url": chat_url(chat_id) or before.chat_url,
                "updates": updates[-MAX_AGENT_UPDATES:],
            }
        )
        tasks[position] = tasks[position].model_copy(update={"agent": agent})
        if status == "done":
            _complete(tasks, position, datetime.date.today())
        _save(tasks)
        return tasks[position]


def agent_clear(task_id: str) -> Task:
    """Take a task back from the agent: the list stops showing its status."""
    return _change(task_id, {"agent": None})


def add_list(name: str, color: ListColor | None) -> TaskList:
    with _lock:
        _, lists = _load()
        added = TaskList(id="l-" + uuid.uuid4().hex[:8], name=_clean_name(name), color=color or LIST_COLORS[len(lists) % len(LIST_COLORS)])
        lists.append(added)
        _write(_lists_file(), lists)
    return added


def edit_list(list_id: str, name: str | None, color: ListColor | None) -> TaskList:
    with _lock:
        _, lists = _load()
        for position, existing in enumerate(lists):
            if existing.id == list_id:
                changes: dict[str, object] = {}
                if name is not None:
                    changes["name"] = _clean_name(name)
                if color is not None:
                    changes["color"] = color
                lists[position] = existing.model_copy(update=changes)
                _write(_lists_file(), lists)
                return lists[position]
    raise NotFoundError("No list with that id.")


def delete_list(list_id: str) -> str:
    """Delete a list; its tasks move to the first list that remains, whose id is answered."""
    with _lock:
        tasks, lists = _load()
        remaining = [existing for existing in lists if existing.id != list_id]
        if len(remaining) == len(lists):
            raise NotFoundError("No list with that id.")
        if not remaining:
            raise RefusedError("Keep at least one list.")
        new_home = remaining[0].id
        tasks[:] = [task.model_copy(update={"list": new_home}) if task.list == list_id else task for task in tasks]
        _write(_lists_file(), remaining)
        _save(tasks)
    return new_home
