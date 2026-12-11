import datetime
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from app_schema.testing import assert_api_schema_describes_app
from flask.testing import FlaskClient

from todo import store
from todo.runner import app

TODAY = datetime.date.today()


def _iso(days_ago: int) -> str:
    return (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=days_ago)).isoformat()


@pytest.fixture
def data_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """An empty data directory for one test, with a workspace whose chat app listens on port 8010."""
    registry = tmp_path / "apps.toml"
    registry.write_text('[[apps]]\nname = "chat"\nurl = "http://localhost:8010"\n')
    directory = tmp_path / "data"
    monkeypatch.setattr(store, "DATA_DIR", directory)
    monkeypatch.setattr(store, "APP_REGISTRY", registry)
    return directory


@pytest.fixture
def client(data_dir: Path) -> Iterator[FlaskClient]:
    with app.test_client() as test_client:
        yield test_client


@pytest.fixture
def empty(client: FlaskClient, data_dir: Path) -> FlaskClient:
    """The app with its two default lists and no tasks."""
    data_dir.mkdir(parents=True)
    (data_dir / "tasks.json").write_text("[]")
    return client


def _state(client: FlaskClient) -> dict[str, Any]:
    return client.get("/api/state").get_json()


def _add(client: FlaskClient, **fields: Any) -> dict[str, Any]:
    response = client.post("/api/tasks", json={"title": "Buy milk", **fields})
    assert response.status_code == 201, response.data
    return response.get_json()


def _save_tasks(data_dir: Path, *records: dict[str, Any]) -> None:
    data_dir.mkdir(parents=True, exist_ok=True)
    (data_dir / "tasks.json").write_text(json.dumps(list(records)))


def _record(task_id: str, **fields: Any) -> dict[str, Any]:
    return {"id": task_id, "title": "Saved earlier", "list": "personal", "created": _iso(60), **fields}


# ---------- the document agents read ----------


def test_the_app_describes_its_api_the_way_its_manifest_says() -> None:
    assert_api_schema_describes_app(app.test_client(), Path(__file__).resolve().parents[2] / "app.toml")


# ---------- the first run, and loading ----------


def test_the_first_run_seeds_two_lists_and_examples_dated_from_the_persons_own_day(client: FlaskClient) -> None:
    tomorrow = (TODAY + datetime.timedelta(days=1)).isoformat()
    state = client.get(f"/api/state?today={tomorrow}").get_json()
    assert [each["name"] for each in state["lists"]] == ["Personal", "Work"]
    assert len(state["tasks"]) == 7
    assert all(task["sample"] for task in state["tasks"])
    assert sum(task["due"] == tomorrow for task in state["tasks"]) == 3
    assert any(task["repeat"] == "weekly" for task in state["tasks"])
    assert any(task["due"] is None for task in state["tasks"])


def test_asking_with_the_revision_already_held_answers_only_that_nothing_changed(empty: FlaskClient) -> None:
    revision = _state(empty)["revision"]
    unchanged = empty.get(f"/api/state?since={revision}").get_json()
    assert unchanged == {"revision": revision, "unchanged": True, "tasks": [], "lists": [], "older_done": 0, "deleted": 0}
    _add(empty)
    changed = empty.get(f"/api/state?since={revision}").get_json()
    assert changed["unchanged"] is False
    assert changed["revision"] != revision
    assert [task["title"] for task in changed["tasks"]] == ["Buy milk"]


def test_tasks_finished_long_ago_are_left_out_of_the_load_and_fetched_in_pages(client: FlaskClient, data_dir: Path) -> None:
    _save_tasks(
        data_dir,
        _record("t-000000000001", completed_at=_iso(40)),
        _record("t-000000000002", completed_at=_iso(50)),
        _record("t-000000000003", completed_at=_iso(2)),
        _record("t-000000000004"),
    )
    state = _state(client)
    assert sorted(task["id"] for task in state["tasks"]) == ["t-000000000003", "t-000000000004"]
    assert state["older_done"] == 2
    page = client.get("/api/tasks/done").get_json()
    assert [task["id"] for task in page["tasks"]] == ["t-000000000003", "t-000000000001", "t-000000000002"]
    assert page["more"] is False
    before = page["tasks"][1]["completed_at"]
    assert [task["id"] for task in client.get(f"/api/tasks/done?before={before}").get_json()["tasks"]] == ["t-000000000002"]


def test_a_file_from_an_older_version_still_loads(client: FlaskClient, data_dir: Path) -> None:
    _save_tasks(
        data_dir,
        _record("t-00000000000a", priority="high", notes="kept"),
        _record("t-00000000000b", agent={"status": "working", "started_at": _iso(1), "updated_at": _iso(1), "mood": "fine"}),
    )
    tasks = _state(client)["tasks"]
    assert "priority" not in tasks[0]
    assert tasks[0]["notes"] == "kept"
    # A task saved before tasks had an order keeps the place it had in the file.
    assert [task["order"] for task in tasks] == [0.0, 1.0]
    assert tasks[1]["agent"]["status"] == "working"


def test_a_damaged_file_is_reported_rather_than_shown_as_an_empty_list(client: FlaskClient, data_dir: Path) -> None:
    data_dir.mkdir(parents=True)
    (data_dir / "tasks.json").write_text('[{"id": "t-0000')
    response = client.get("/api/state")
    assert response.status_code == 500
    assert "can't be read" in response.get_json()["detail"]
    assert str(data_dir) in response.get_json()["detail"]


def test_the_days_first_change_keeps_the_previous_file_beside_it(empty: FlaskClient, data_dir: Path) -> None:
    _add(empty, title="First")
    assert json.loads((data_dir / "tasks.backup.json").read_text()) == []
    _add(empty, title="Second")
    # A second change the same day leaves the day's backup as it was.
    assert json.loads((data_dir / "tasks.backup.json").read_text()) == []
    assert len(json.loads((data_dir / "tasks.json").read_text())) == 2


# ---------- adding and editing ----------


def test_a_task_needs_only_a_title_and_goes_to_the_end_of_the_first_list(empty: FlaskClient) -> None:
    first = _add(empty, title="  Buy   milk ")
    second = _add(empty, title="Call the bank")
    assert first["title"] == "Buy milk"
    assert (first["list"], first["due"], first["repeat"], first["completed_at"]) == ("personal", None, None, None)
    assert second["order"] > first["order"]


def test_a_list_can_be_named_by_its_name_as_an_agent_would(empty: FlaskClient) -> None:
    assert _add(empty, list="work")["list"] == "work"
    assert _add(empty, list="Work")["list"] == "work"
    refused = empty.post("/api/tasks", json={"title": "x", "list": "Holidays"})
    assert (refused.status_code, refused.get_json()) == (400, {"detail": "That list doesn't exist."})


def test_an_imported_task_keeps_where_it_came_from_and_a_typed_one_has_no_source(empty: FlaskClient) -> None:
    source = {"label": "Gmail", "url": "https://mail.google.com/mail/u/0/#inbox/18c2"}
    imported = _add(empty, title="Reply to Dana about the lease", source=source)
    assert imported["source"] == source
    assert next(task for task in _state(empty)["tasks"] if task["id"] == imported["id"])["source"] == source
    assert _add(empty, title="Typed here")["source"] is None
    assert _add(empty, title="From a pasted list", source={"label": "A pasted list"})["source"] == {"label": "A pasted list", "url": None}


@pytest.mark.parametrize(
    ("body", "detail"),
    [
        ({"title": "   "}, "A task needs a title."),
        ({"title": "x", "due": "next friday"}, "Dates look like 2026-12-31."),
    ],
)
def test_a_task_the_app_cannot_take_is_refused_in_words(empty: FlaskClient, body: dict[str, Any], detail: str) -> None:
    response = empty.post("/api/tasks", json=body)
    assert (response.status_code, response.get_json()) == (400, {"detail": detail})
    assert _state(empty)["tasks"] == []


def test_the_page_can_name_the_task_it_adds_but_not_reuse_an_id(empty: FlaskClient) -> None:
    assert _add(empty, id="t-0123456789ab")["id"] == "t-0123456789ab"
    assert empty.post("/api/tasks", json={"title": "again", "id": "t-0123456789ab"}).status_code == 400
    assert _add(empty, id="not-an-id")["id"] != "not-an-id"


def test_an_edit_changes_only_what_it_names_and_null_clears_the_due_day(empty: FlaskClient) -> None:
    task = _add(empty, due="2026-12-24", notes="wrap it")
    edited = empty.patch(f"/api/tasks/{task['id']}", json={"title": "Buy oat milk"}).get_json()
    assert (edited["title"], edited["due"], edited["notes"]) == ("Buy oat milk", "2026-12-24", "wrap it")
    cleared = empty.patch(f"/api/tasks/{task['id']}", json={"due": None, "order": 0.5, "repeat": "daily", "list": "Work"}).get_json()
    assert (cleared["due"], cleared["order"], cleared["repeat"], cleared["list"]) == (None, 0.5, "daily", "work")
    assert empty.patch("/api/tasks/t-ffffffffffff", json={"title": "x"}).status_code == 404


# ---------- completing, and repeating tasks ----------


def test_completing_a_repeating_task_leaves_the_next_one_and_reopening_takes_it_back(empty: FlaskClient) -> None:
    task = _add(empty, due=TODAY.isoformat(), repeat="weekly", notes="keep me")
    done = empty.post(f"/api/tasks/{task['id']}/complete", json={"today": TODAY.isoformat()}).get_json()
    follow_up = done["next"]
    assert done["task"]["completed_at"] is not None
    assert done["task"]["next_id"] == follow_up["id"] != task["id"]
    assert follow_up["due"] == (TODAY + datetime.timedelta(days=7)).isoformat()
    assert (follow_up["title"], follow_up["notes"], follow_up["repeat"], follow_up["completed_at"]) == ("Buy milk", "keep me", "weekly", None)
    reopened = empty.post(f"/api/tasks/{task['id']}/complete", json={"done": False}).get_json()
    assert reopened["task"]["completed_at"] is None
    assert [each["id"] for each in _state(empty)["tasks"]] == [task["id"]]


def test_reopening_keeps_a_next_occurrence_that_was_itself_completed(empty: FlaskClient) -> None:
    task = _add(empty, due=TODAY.isoformat(), repeat="daily")
    follow_up = empty.post(f"/api/tasks/{task['id']}/complete", json={}).get_json()["next"]
    empty.post(f"/api/tasks/{follow_up['id']}/complete", json={})
    empty.post(f"/api/tasks/{task['id']}/complete", json={"done": False})
    ids = {each["id"] for each in _state(empty)["tasks"]}
    assert follow_up["id"] in ids


def test_a_task_that_does_not_repeat_leaves_nothing_behind(empty: FlaskClient) -> None:
    task = _add(empty)
    done = empty.post(f"/api/tasks/{task['id']}/complete", json={}).get_json()
    assert done["next"] is None
    assert len(_state(empty)["tasks"]) == 1


# ---------- deleting ----------


def test_a_deleted_task_leaves_the_list_and_can_be_restored(empty: FlaskClient) -> None:
    task = _add(empty)
    assert empty.delete(f"/api/tasks/{task['id']}").get_json()["deleted_at"] is not None
    state = _state(empty)
    assert (state["tasks"], state["deleted"]) == ([], 1)
    assert [each["id"] for each in empty.get("/api/tasks/deleted").get_json()["tasks"]] == [task["id"]]
    assert empty.post(f"/api/tasks/{task['id']}/restore").get_json()["deleted_at"] is None
    state = _state(empty)
    assert ([each["id"] for each in state["tasks"]], state["deleted"]) == ([task["id"]], 0)


def test_a_task_deleted_over_thirty_days_ago_is_dropped_at_the_next_change(client: FlaskClient, data_dir: Path) -> None:
    _save_tasks(data_dir, _record("t-000000000001", deleted_at=_iso(31)), _record("t-000000000002", deleted_at=_iso(3)))
    _add(client)
    saved = json.loads((data_dir / "tasks.json").read_text())
    assert [each["id"] for each in saved if each["deleted_at"]] == ["t-000000000002"]


def test_clearing_the_examples_takes_every_example_and_nothing_else(client: FlaskClient) -> None:
    examples = _state(client)["tasks"]
    mine = _add(client, title="My own task")
    renamed = client.patch(f"/api/tasks/{examples[0]['id']}", json={"title": "Now it is mine"}).get_json()
    client.post(f"/api/tasks/{examples[1]['id']}/complete", json={})
    client.patch(f"/api/tasks/{examples[2]['id']}", json={"order": 99})
    cleared = client.post("/api/samples/clear").get_json()["ids"]
    # Rewriting an example made it the person's own; completing or moving one did not.
    assert renamed["sample"] is False
    assert sorted(cleared) == sorted(each["id"] for each in examples[1:])
    assert sorted(each["id"] for each in _state(client)["tasks"]) == sorted([mine["id"], renamed["id"]])
    assert client.post("/api/samples/clear").get_json()["ids"] == []


# ---------- Do it for me ----------


def test_handing_off_answers_a_short_message_for_the_chat_and_keeps_the_how_in_the_brief(empty: FlaskClient) -> None:
    task = _add(empty, title="Book a table for Friday", notes="Somewhere quiet", due="2026-12-04", list="work")
    handed = empty.post(f"/api/tasks/{task['id']}/handoff", json={"note": "under $40 a head"}).get_json()
    message = handed["message"]
    assert handed["task"]["agent"]["status"] == "queued"
    assert handed["task"]["agent"]["note"] == "under $40 a head"
    assert 'Please do this for me, from my to-do list: "Book a table for Friday"' in message
    for expected in ("Details: Somewhere quiet", "Due: Friday, December 4, 2026", "List: Work", "My instructions: under $40 a head"):
        assert expected in message
    assert f"/api/tasks/{task['id']}/brief" in message
    # The person reads this message: no commands in it, and no status names.
    assert "curl" not in message
    assert "needs_you" not in message
    brief = empty.get(f"/api/tasks/{task['id']}/brief")
    assert brief.mimetype == "text/plain"
    text = brief.get_data(as_text=True)
    assert f"/api/tasks/{task['id']}/agent -d status=working" in text
    for status in ("working", "needs_you", "done", "failed"):
        assert f"  {status} " in text
    assert "under $40 a head" in text


def test_an_agent_reports_with_form_fields_or_json_and_its_chat_is_linked(empty: FlaskClient) -> None:
    task = _add(empty)
    empty.post(f"/api/tasks/{task['id']}/handoff", json={})
    working = empty.post(
        f"/api/tasks/{task['id']}/agent", data={"status": "working", "text": "I couldn't \"find\" it yet", "chat": "agent-abc123"}
    ).get_json()
    assert working["agent"]["status"] == "working"
    assert working["agent"]["chat_url"] == "http://localhost:8010/?chat=agent-abc123"
    assert [update["text"] for update in working["agent"]["updates"]] == ["Handed off to your agent.", "I couldn't \"find\" it yet"]
    asking = empty.post(f"/api/tasks/{task['id']}/agent", json={"status": "needs_you", "text": "Which account?"}).get_json()
    assert asking["agent"]["status"] == "needs_you"
    # A later report that names no chat keeps the link.
    assert asking["agent"]["chat_url"] == "http://localhost:8010/?chat=agent-abc123"
    assert asking["completed_at"] is None


def test_a_chat_id_that_is_not_an_id_is_not_made_into_a_link(empty: FlaskClient) -> None:
    task = _add(empty)
    reported = empty.post(f"/api/tasks/{task['id']}/agent", data={"status": "working", "chat": "x/../../evil?y=1"}).get_json()
    assert reported["agent"]["chat_url"] is None


def test_done_from_the_agent_checks_the_task_off_and_a_repeating_one_comes_back(empty: FlaskClient) -> None:
    task = _add(empty, due=TODAY.isoformat(), repeat="daily")
    done = empty.post(f"/api/tasks/{task['id']}/agent", data={"status": "done", "text": "Ordered: https://example.com/o/1"}).get_json()
    assert done["completed_at"] is not None
    assert done["agent"]["updates"][-1]["text"] == "Ordered: https://example.com/o/1"
    open_tasks = [each for each in _state(empty)["tasks"] if not each["completed_at"]]
    assert [(each["id"] == done["next_id"], each["agent"]) for each in open_tasks] == [(True, None)]


@pytest.mark.parametrize("fields", [{"status": "thinking"}, {"text": "no status"}])
def test_a_report_the_app_cannot_read_is_refused(empty: FlaskClient, fields: dict[str, str]) -> None:
    task = _add(empty)
    assert empty.post(f"/api/tasks/{task['id']}/agent", data=fields).status_code == 400
    assert _state(empty)["tasks"][0]["agent"] is None


def test_taking_a_task_back_clears_the_agents_status(empty: FlaskClient) -> None:
    task = _add(empty)
    empty.post(f"/api/tasks/{task['id']}/handoff", json={})
    assert empty.delete(f"/api/tasks/{task['id']}/agent").get_json()["agent"] is None
    assert empty.post("/api/tasks/t-ffffffffffff/agent", data={"status": "working"}).status_code == 404


# ---------- lists ----------


def test_lists_are_added_recoloured_and_deleted_with_their_tasks_moving_home(empty: FlaskClient) -> None:
    added = empty.post("/api/lists", json={"name": "  Home  "}).get_json()
    # With no colour named, a new list takes the next colour nobody is using yet.
    assert (added["name"], added["color"]) == ("Home", "purple")
    assert empty.patch(f"/api/lists/{added['id']}", json={"name": "House", "color": "pink"}).get_json() == {
        "id": added["id"],
        "name": "House",
        "color": "pink",
    }
    task = _add(empty, list=added["id"])
    assert empty.delete(f"/api/lists/{added['id']}").get_json() == {"id": added["id"], "moved_to": "personal"}
    state = _state(empty)
    assert [each["name"] for each in state["lists"]] == ["Personal", "Work"]
    assert [(each["id"], each["list"]) for each in state["tasks"]] == [(task["id"], "personal")]


def test_the_last_list_cannot_be_deleted(empty: FlaskClient) -> None:
    assert empty.delete("/api/lists/work").status_code == 200
    refused = empty.delete("/api/lists/personal")
    assert (refused.status_code, refused.get_json()) == (400, {"detail": "Keep at least one list."})
    assert empty.delete("/api/lists/l-nothere0").status_code == 404
    assert empty.post("/api/lists", json={"name": "   "}).status_code == 400


# ---------- the page and its files ----------


def test_the_page_carries_the_shell_script_under_a_policy_that_admits_it(client: FlaskClient) -> None:
    page = client.get("/")
    html = page.get_data(as_text=True)
    assert "window.shellConnection = connection;" in html
    assert '<script type="module" src="/assets/app.js"></script>' in html
    assert "<!--SHELL-->" not in html
    policy = page.headers["Content-Security-Policy"]
    assert "script-src 'self' 'report-sample' 'sha256-" in policy


@pytest.mark.frontend
def test_every_file_the_page_loads_is_served_and_revalidates(client: FlaskClient) -> None:
    for name in ("tokens.css", "app.css", "app.js", "kit.js", "quickadd.js", "dates.js", "icon.svg"):
        served = client.get(f"/assets/{name}")
        assert served.status_code == 200, name
        assert served.headers["Cache-Control"] == "no-cache"
        again = client.get(f"/assets/{name}", headers={"If-None-Match": served.headers["ETag"]})
        assert again.status_code == 304, name
    assert client.get("/assets/runner.py").status_code == 404
    assert client.get("/assets/..%2Frunner.py").status_code == 404
