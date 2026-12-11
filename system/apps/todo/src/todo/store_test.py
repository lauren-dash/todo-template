import datetime

import pytest

from todo.models import Repeat
from todo.store import next_due


def _day(text: str) -> datetime.date:
    return datetime.date.fromisoformat(text)


@pytest.mark.parametrize(
    ("due", "repeat", "today", "expected"),
    [
        # Done on its day: the next one is one step on.
        ("2026-12-02", "daily", "2026-12-02", "2026-12-03"),
        ("2026-12-07", "weekly", "2026-12-07", "2026-12-14"),
        ("2026-12-15", "monthly", "2026-12-15", "2027-01-15"),
        ("2026-12-25", "yearly", "2026-12-25", "2027-12-25"),
        # Done late: the next one is the first after today, on the task's own weekday or day of the month.
        ("2026-11-23", "weekly", "2026-12-02", "2026-12-07"),
        ("2026-09-15", "monthly", "2026-12-20", "2027-01-15"),
        ("2024-06-01", "yearly", "2026-12-02", "2027-06-01"),
        ("2026-11-20", "daily", "2026-12-02", "2026-12-03"),
        # Done early: the next one still comes after the due day.
        ("2026-12-07", "weekly", "2026-12-02", "2026-12-14"),
        ("2026-12-15", "monthly", "2026-12-02", "2027-01-15"),
        # Weekdays skip the weekend (2026-12-04 is a Friday, 2026-12-05 a Saturday).
        ("2026-12-04", "weekdays", "2026-12-04", "2026-12-07"),
        ("2026-12-02", "weekdays", "2026-12-02", "2026-12-03"),
        ("2026-12-02", "weekdays", "2026-12-05", "2026-12-07"),
        # A month too short for the day gets its last day.
        ("2027-01-31", "monthly", "2027-01-31", "2027-02-28"),
        ("2028-02-29", "yearly", "2028-02-29", "2029-02-28"),
    ],
)
def test_next_due_is_the_first_occurrence_after_both_the_due_day_and_today(
    due: str, repeat: Repeat, today: str, expected: str
) -> None:
    assert next_due(_day(due), repeat, _day(today)) == _day(expected)


def test_a_repeating_task_with_no_due_day_counts_from_today() -> None:
    assert next_due(None, "weekly", _day("2026-12-02")) == _day("2026-12-09")
    assert next_due(None, "daily", _day("2026-12-02")) == _day("2026-12-03")
