"""What "Do it for me" tells the agent: the short message that starts its chat, and the brief it reads next.

The message is what the person sees in their chat, so it is short and in their words. Everything about *how* to
report progress is kept out of it and served as the brief, a plain-text page the message points the agent to. To
change what agents are told (a house style, a spending limit, an account to prefer), edit the text here.
"""

import datetime

from todo.models import Task

REPEAT_WORDS = {
    "daily": "every day",
    "weekdays": "every weekday",
    "weekly": "every week",
    "monthly": "every month",
    "yearly": "every year",
}


def ground_rules(whom: str) -> str:
    """What the agent may not do without asking. Said in the chat message too, where the person sees the promise."""
    return (
        f"Check with {whom} before paying for anything, sending messages to other people for {whom}, or doing "
        "anything that can't be undone."
    )


def _when(due: str) -> str:
    day = datetime.date.fromisoformat(due)
    return f"{day:%A, %B} {day.day}, {day.year}"


def _task_lines(task: Task, list_name: str, note: str) -> list[str]:
    lines = []
    if task.notes:
        lines.append(f"Details: {task.notes}")
    if task.due:
        lines.append(f"Due: {_when(task.due)}" + (f" (repeats {REPEAT_WORDS[task.repeat]})" if task.repeat else ""))
    if list_name:
        lines.append(f"List: {list_name}")
    if note:
        lines.append(f"My instructions: {note}")
    return lines


def chat_message(task: Task, list_name: str, note: str, brief_url: str) -> str:
    """The first message of the chat that does the task."""
    return "\n".join(
        [
            f'Please do this for me, from my to-do list: "{task.title}"',
            *_task_lines(task, list_name, note),
            "",
            ground_rules("me"),
            "",
            f"(For the agent: before you start, read {brief_url} . It says how to show your progress on this task.)",
        ]
    )


def brief(task: Task, list_name: str, report_url: str) -> str:
    """What the agent reads before starting: the task, and how to keep it up to date in the app."""
    note = task.agent.note if task.agent else ""
    report = f'curl -s {report_url} -d status=working --data-urlencode "text=What you are doing now" -d "chat=$MINDS_CHAT_ID"'
    return "\n".join(
        [
            "You were handed a task from the person's To-do app. They follow your progress on the task there, so keep it",
            "up to date as you go.",
            "",
            f'The task: "{task.title}"',
            *_task_lines(task, list_name, note),
            "",
            "Report with this command (curl sends the fields as a plain form, so quotes in the text need no escaping",
            "beyond the shell's own):",
            "",
            f"  {report}",
            "",
            "text is one short, plain line written for the person. status is one of:",
            "  working    you have started, or moved to a new stage. Send it now, before anything else, and at each stage.",
            "  needs_you  you need their answer or approval. Put the question in text, and ask it in the chat too.",
            "  done       it is finished. Put the result in text, with any links. This also checks the task off.",
            "  failed     it cannot be done. Put the reason in text.",
            "",
            "Do the task end to end if you can, using their connected accounts, or a browser they can watch for anything",
            "that needs their sign-in. " + ground_rules("them"),
            "",
        ]
    )
