"""What the to-do list stores and what its API exchanges, as pydantic models.

The same ``Task`` is what ``tasks.json`` holds, what the page draws and what the API document publishes, so the
three cannot drift apart. To give tasks a new property, add a field here with a default (so the tasks already
saved still load), let ``NewTask`` and ``TaskEdit`` carry it, apply it in ``store.py`` and draw it in
``assets/app.js``.
"""

from typing import Final, Literal

from imbue.imbue_common.frozen_model import FrozenModel
from pydantic import Field

AgentStatus = Literal["queued", "working", "needs_you", "done", "failed"]
Repeat = Literal["daily", "weekdays", "weekly", "monthly", "yearly"]
ListColor = Literal["green", "blue", "purple", "orange", "pink", "gray"]
LIST_COLORS: Final[tuple[ListColor, ...]] = ("green", "blue", "purple", "orange", "pink", "gray")


class AgentUpdate(FrozenModel):
    """One thing the agent said about a task it was handed."""

    at: str = Field(description="When it said so, as an ISO 8601 time")
    status: AgentStatus = Field(description="Where the task stood at that moment")
    text: str = Field(description="What the agent said, in plain words")


class AgentState(FrozenModel):
    """Where a handed-off task stands with the agent doing it."""

    status: AgentStatus = Field(
        description="queued (handed off, not picked up yet), working, needs_you (waiting on the person), done or failed"
    )
    note: str = Field(default="", description="The instructions the person gave when handing the task off")
    chat_url: str | None = Field(default=None, description="The address of the chat the agent is working in, once it has said")
    started_at: str = Field(description="When the task was handed off, as an ISO 8601 time")
    updated_at: str = Field(description="When the agent last reported, as an ISO 8601 time")
    updates: tuple[AgentUpdate, ...] = Field(default=(), description="Everything the agent reported, oldest first")


class Source(FrozenModel):
    """Where a task was brought in from, so it can be opened there and is not brought in twice."""

    label: str = Field(description="The place it came from, as the person knows it: Gmail, Notion, Slack")
    url: str | None = Field(default=None, description="The address of the original (the email, the page, the message)")


class Task(FrozenModel):
    """One to-do."""

    id: str = Field(description="The task's id, 't-' and twelve hex digits")
    title: str = Field(description="What there is to do")
    notes: str = Field(default="", description="Details, links, anything worth keeping with the task")
    list: str = Field(description="The id of the list the task is in")
    due: str | None = Field(default=None, description="The day it is due, as YYYY-MM-DD; null for no date")
    repeat: Repeat | None = Field(
        default=None, description="How often it comes back once completed: daily, weekdays, weekly, monthly or yearly; null for once"
    )
    order: float = Field(default=0, description="Where the task sits among the others: lower numbers come first")
    created: str = Field(description="When it was added, as an ISO 8601 time")
    completed_at: str | None = Field(default=None, description="When it was checked off; null while it is open")
    deleted_at: str | None = Field(default=None, description="When it was deleted; deleted tasks are kept for 30 days")
    agent: AgentState | None = Field(default=None, description="Set once the task has been handed to an agent")
    source: Source | None = Field(default=None, description="Where the task was brought in from; null for one typed here")
    sample: bool = Field(default=False, description="True for an example task from the first run whose title and notes nobody has rewritten")
    next_id: str | None = Field(
        default=None, description="For a completed repeating task, the id of the next occurrence it left behind"
    )


class TaskList(FrozenModel):
    """A list tasks are sorted into."""

    id: str = Field(description="The list's id")
    name: str = Field(description="The list's name")
    color: ListColor = Field(description="The colour of the list's dot")


class NewTask(FrozenModel):
    """A task to add."""

    title: str = Field(description="What there is to do")
    list: str | None = Field(default=None, description="The list's id or its name; the first list when left out")
    due: str | None = Field(default=None, description="The day it is due, as YYYY-MM-DD")
    notes: str = Field(default="", description="Details to keep with the task")
    repeat: Repeat | None = Field(default=None, description="daily, weekdays, weekly, monthly or yearly")
    id: str | None = Field(default=None, description="An id to give the task ('t-' and twelve hex digits); one is made when left out")
    source: Source | None = Field(default=None, description="Where the task was brought in from, with a link to the original")


class TaskEdit(FrozenModel):
    """The properties of a task to change; any left out stay as they are."""

    title: str | None = Field(default=None, description="The new title")
    notes: str | None = Field(default=None, description="The new notes")
    list: str | None = Field(default=None, description="The id or name of the list to move the task to")
    due: str | None = Field(default=None, description="The new due day as YYYY-MM-DD, or null to clear it")
    repeat: Repeat | None = Field(default=None, description="How often it repeats, or null for once")
    order: float | None = Field(default=None, description="Where to put it among the other tasks: lower numbers come first")


class Completion(FrozenModel):
    """Whether to check a task off or bring it back."""

    done: bool = Field(default=True, description="True to check the task off, false to reopen it")
    today: str | None = Field(default=None, description="The person's own date as YYYY-MM-DD, which a repeating task counts from")


class Completed(FrozenModel):
    """A task after it was checked off or reopened."""

    task: Task = Field(description="The task as it is now")
    next: Task | None = Field(default=None, description="The next occurrence a repeating task left behind, when it was checked off")


class Handoff(FrozenModel):
    """Extra instructions for the agent taking a task."""

    note: str = Field(default="", description="Anything the agent should know, in the person's words")


class HandoffResponse(FrozenModel):
    """A task handed to an agent, and the message that starts the agent's chat."""

    task: Task = Field(description="The task, now marked as handed off")
    message: str = Field(description="The message to send to a chat so an agent does the task")


class AgentReport(FrozenModel):
    """What an agent says about the task it is doing."""

    status: AgentStatus = Field(
        description="working at each stage, needs_you to ask the person something, done when finished, failed when it cannot be done"
    )
    text: str = Field(default="", description="One short, plain line for the person: what is happening, the question, or the result")
    chat: str | None = Field(default=None, description="The id of the chat the agent is working in, so the task can link to it")


class NewList(FrozenModel):
    """A list to add."""

    name: str = Field(description="The list's name")
    color: ListColor | None = Field(default=None, description="The colour of its dot; the next unused one when left out")


class ListEdit(FrozenModel):
    """The properties of a list to change."""

    name: str | None = Field(default=None, description="The new name")
    color: ListColor | None = Field(default=None, description="The new colour")


class ListDeleted(FrozenModel):
    """A list that was deleted."""

    id: str = Field(description="The deleted list's id")
    moved_to: str = Field(description="The id of the list its tasks moved to")


class TasksPage(FrozenModel):
    """Some tasks out of a longer run."""

    tasks: tuple[Task, ...] = Field(description="The tasks, newest first")
    more: bool = Field(default=False, description="Whether there are more beyond these")


class SamplesCleared(FrozenModel):
    """The example tasks that were cleared."""

    ids: tuple[str, ...] = Field(description="The ids of the tasks moved to the recently deleted")


class StateResponse(FrozenModel):
    """Everything the page draws."""

    revision: str = Field(description="A stamp that changes whenever any task or list does")
    unchanged: bool = Field(default=False, description="True when nothing changed since the revision the caller already holds")
    tasks: tuple[Task, ...] = Field(default=(), description="Every open task, and the tasks finished in the last 30 days")
    lists: tuple[TaskList, ...] = Field(default=(), description="The lists, in order")
    older_done: int = Field(default=0, description="How many finished tasks are older than that")
    deleted: int = Field(default=0, description="How many tasks are in the recently deleted")


class HealthResponse(FrozenModel):
    """What the health probe answers."""

    status: str = Field(description="Always 'ok'")
