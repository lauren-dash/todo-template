"""To-do: a simple task list whose headline feature is "Do it for me" -- hand any task to an agent.

The app is four small modules: ``models.py`` (what a task and a list are), ``store.py`` (the data and its rules:
repeating, ordering, the recently deleted), ``handoff.py`` (what the agent is told) and this one (the routes). The
page is ``assets/page.html`` with its styles and scripts beside it.

Services run from /home/user/workspace (the repo root). Conventions:

- Persistent state lives under ``store.DATA_DIR``, which defaults to ``data/.apps/todo/`` and honors the
  ``TODO_DATA_DIR`` env var, so an editing agent can point a throwaway instance at a *copy* of the data instead of
  the live store (see the update-app skill). Do NOT use ``Path(__file__)``-based paths for state.
- Static assets shipped alongside this file: ``Path(__file__).parent / "assets/..."``.
- Listen port: bind ``PORT`` (defined below), which defaults to this app's assigned port but honors the
  ``TODO_PORT`` env var, so an editing agent can boot a throwaway instance on a *spare* port alongside the live one.

This is a synchronous Flask app served by the threaded Werkzeug server. The app owns its own browser origin (the
forwarder routes ``http://todo.<workspace-host>/`` straight to this port), so it serves at ``/`` and
root-absolute URLs work unmodified.
"""

import base64
import gzip
import hashlib
import os
from pathlib import Path

from app_schema.api_schema import (
    DEFAULT_API_SCHEMA_PATH,
    RouteModels,
    RouteTable,
    SchemalessRoute,
    register_api_schema_route,
)
from app_schema.errors import InvalidRequestBodyError
from app_schema.routes import error_response, model_response, parse_request_body
from flask import Flask, Response, abort, request, send_file
from imbue.imbue_common.logging import setup_logging
from loguru import logger
from pydantic import ValidationError
from werkzeug.serving import run_simple

from todo import handoff, store
from todo.models import (
    AgentReport,
    Completed,
    Completion,
    Handoff,
    HandoffResponse,
    HealthResponse,
    ListDeleted,
    ListEdit,
    NewList,
    NewTask,
    SamplesCleared,
    StateResponse,
    Task,
    TaskEdit,
    TaskList,
    TasksPage,
)

# Listen port. Defaults to this app's assigned port but is overridable via the ``TODO_PORT`` env var so an editing
# agent can boot a throwaway instance on a spare port next to the live one (see the update-app skill). Never
# hardcode the port at the ``run_simple`` call, or the override is bypassed.
PORT = int(os.environ.get("TODO_PORT", "8082"))

# The browser-side modules the workspace shell builds and every app serves from its own origin: the app contract
# (how a page talks to the shell framing it) and the element context menu (the right-click menu whose last rows hand
# the clicked element to a chat). A module import is a fetch without cookies, which the forwarder refuses across
# origins, so they are served here rather than from the shell. Relative to the repo root the service runs from.
SHELL_STATIC_MODULES_DIR = Path("system/apps/system_interface/imbue/system_interface/static/_static")
SHELL_STATIC_MODULE_NAMES = ("app_contract.js", "context_menu.js")

# The script every page serves (keep it on every page): it connects the page to the shell, reports where the page
# is on the handshake so the shell can reopen this app's window at the same place, and installs the element context
# menu. The page's own script reaches the shell through ``window.shellConnection``: that is how "Do it for me"
# starts a chat and how "Make it yours" drafts a message. A page visited outside the shell runs it harmlessly.
SHELL_PAGE_SCRIPT_BODY = """
  import { connectToShell } from "/_static/app_contract.js";
  import { installElementContextMenu } from "/_static/context_menu.js";
  let handshake = null;
  const connection = connectToShell({
    onHandshake: (received) => {
      handshake = received;
      connection.location(location.pathname + location.search, document.title);
    },
  });
  installElementContextMenu({ connection, handshake: () => handshake });
  window.shellConnection = connection;
"""
SHELL_PAGE_SCRIPT = f'<script type="module">{SHELL_PAGE_SCRIPT_BODY}</script>'


def inline_script_source(body: str) -> str:
    """The Content-Security-Policy source admitting one inline <script> whose body is exactly ``body``."""
    return "'sha256-" + base64.b64encode(hashlib.sha256(body.encode()).digest()).decode() + "'"


# Every HTML page is served under this policy (the app is reachable from the internet once the workspace is
# shared): scripts only from this origin plus the inline blocks listed here by hash, fetches and images only from
# this origin, inline styles, no plugins. Anything else a page pulls in (a CDN script, a font hosted elsewhere, a
# third-party API called from the browser) is blocked until its origin is added to the matching directive.
# The browser posts every block to ``/_csp-report`` below, which logs it on stderr (the supervisor log).
CONTENT_SECURITY_POLICY = (
    "default-src 'self'; "
    f"script-src 'self' 'report-sample' {inline_script_source(SHELL_PAGE_SCRIPT_BODY)}; "
    "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src http: https:; "
    "object-src 'none'; base-uri 'self'; form-action 'self'; "
    "report-uri /_csp-report"
)
BROWSER_EXTENSION_SCHEMES = ("chrome-extension:", "moz-extension:", "safari-web-extension:")

ASSETS_DIR = Path(__file__).parent / "assets"
# The app's icon sits beside its manifest; the page shows the same file in its sidebar.
ICON_FILE = Path(__file__).parents[2] / "icon.svg"
ASSET_TYPES = {
    "tokens.css": "text/css",
    "app.css": "text/css",
    "app.js": "text/javascript",
    "dates.js": "text/javascript",
    "kit.js": "text/javascript",
    "quickadd.js": "text/javascript",
    "icon.svg": "image/svg+xml",
}
COMPRESSIBLE = ("application/json", "text/html", "text/javascript", "text/css", "text/plain")
DONE_PAGE_SIZE = 200

# What every route exchanges, which the app's API document publishes and every parse and answer is checked against
# (build-app skill, "The app describes its own API"): a route that reads or answers JSON names its pydantic models
# here and uses ``parse_request_body`` and ``model_response``; a page or a file is declared schemaless with the reason.
ROUTE_TABLE: RouteTable = {
    ("GET", "/"): SchemalessRoute(reason="the app's page"),
    ("GET", "/assets/{name}"): SchemalessRoute(reason="one of the page's own style or script files"),
    ("GET", "/_static/{basename}"): SchemalessRoute(reason="a browser-side module the shell builds"),
    ("GET", "/health"): RouteModels(response_model=HealthResponse),
    ("POST", "/_csp-report"): SchemalessRoute(reason="the browser's report of what the page's policy blocked"),
    ("GET", "/api/state"): RouteModels(response_model=StateResponse),
    ("GET", "/api/tasks/done"): RouteModels(response_model=TasksPage),
    ("GET", "/api/tasks/deleted"): RouteModels(response_model=TasksPage),
    ("POST", "/api/tasks"): RouteModels(request_model=NewTask, response_model=Task, success_status=201),
    ("PATCH", "/api/tasks/{task_id}"): RouteModels(request_model=TaskEdit, response_model=Task),
    ("DELETE", "/api/tasks/{task_id}"): RouteModels(response_model=Task),
    ("POST", "/api/tasks/{task_id}/restore"): RouteModels(response_model=Task),
    ("POST", "/api/tasks/{task_id}/complete"): RouteModels(request_model=Completion, response_model=Completed),
    ("POST", "/api/tasks/{task_id}/handoff"): RouteModels(request_model=Handoff, response_model=HandoffResponse),
    ("GET", "/api/tasks/{task_id}/brief"): SchemalessRoute(reason="plain-text instructions for the agent doing the task"),
    # The view reads the body itself: an agent reports with curl's form fields as readily as with JSON.
    ("POST", "/api/tasks/{task_id}/agent"): RouteModels(request_model=AgentReport, response_model=Task, is_body_parsed_by_view=True),
    ("DELETE", "/api/tasks/{task_id}/agent"): RouteModels(response_model=Task),
    ("POST", "/api/samples/clear"): RouteModels(response_model=SamplesCleared),
    ("POST", "/api/lists"): RouteModels(request_model=NewList, response_model=TaskList, success_status=201),
    ("PATCH", "/api/lists/{list_id}"): RouteModels(request_model=ListEdit, response_model=TaskList),
    ("DELETE", "/api/lists/{list_id}"): RouteModels(response_model=ListDeleted),
}

app = Flask("todo", static_folder=None)
# The app describes its own API: an OpenAPI document of every route below, served at the manifest's
# api_schema_path. It is how an agent in any chat learns to add, change and complete tasks here.
register_api_schema_route(
    app,
    DEFAULT_API_SCHEMA_PATH,
    title="To-do",
    description=(
        "A to-do list: add, schedule, repeat and reorder tasks in lists, import tasks with a link back to their "
        "source, and hand any task to your agent with Do it for me, which reports progress on the task."
    ),
    route_table=ROUTE_TABLE,
)


# ---------- answers every route shares ----------


@app.errorhandler(store.NotFoundError)
def answer_not_found(error: store.NotFoundError) -> Response:
    return error_response(str(error), 404)


@app.errorhandler(store.RefusedError)
def answer_refused(error: store.RefusedError) -> Response:
    return error_response(str(error), 400)


@app.errorhandler(store.StoreDamagedError)
def answer_damaged(error: store.StoreDamagedError) -> Response:
    logger.error("The to-do data under {} cannot be read: {}", store.DATA_DIR, error)
    return error_response(f"The saved tasks can't be read ({error}). The files are in {store.DATA_DIR}.", 500)


@app.after_request
def add_content_security_policy(response: Response) -> Response:
    if response.mimetype == "text/html":
        response.headers.setdefault("Content-Security-Policy", CONTENT_SECURITY_POLICY)
    return response


@app.after_request
def compress(response: Response) -> Response:
    """Gzip text answers for browsers that take it; over a remote link the size is the wait."""
    if (
        response.direct_passthrough
        or not 200 <= response.status_code < 300
        or response.mimetype not in COMPRESSIBLE
        or "gzip" not in request.headers.get("Accept-Encoding", "")
        or "Content-Encoding" in response.headers
    ):
        return response
    body = response.get_data()
    if len(body) < 1024:
        return response
    response.set_data(gzip.compress(body, compresslevel=5))
    response.headers["Content-Encoding"] = "gzip"
    response.headers.add("Vary", "Accept-Encoding")
    return response


# ---------- the page ----------


@app.route("/")
def index() -> Response:
    """The to-do list."""
    page = (ASSETS_DIR / "page.html").read_text().replace("<!--SHELL-->", SHELL_PAGE_SCRIPT)
    return Response(page, mimetype="text/html")


@app.route("/assets/<name>")
def asset(name: str) -> Response:
    """One of the page's own style or script files."""
    if name not in ASSET_TYPES:
        abort(404)
    content = (ICON_FILE if name == "icon.svg" else ASSETS_DIR / name).read_bytes()
    response = Response(content, mimetype=ASSET_TYPES[name])
    # The browser keeps its copy but asks each time whether it is current (a short "not modified" answer), so an
    # edit to a file shows on the next load with no version numbers to bump.
    response.set_etag(hashlib.sha256(content).hexdigest()[:16])
    response.headers["Cache-Control"] = "no-cache"
    response.make_conditional(request)
    return response


# ---------- tasks ----------


@app.route("/api/state")
def state() -> Response:
    """Every open task, the tasks finished in the last 30 days, and the lists.

    Pass ``?since=<revision>`` with the revision of the state you already hold: when nothing has changed the answer
    is just ``unchanged: true``, so asking often is cheap. ``?today=YYYY-MM-DD`` gives the person's own date, used
    to date the example tasks on the very first run.
    """
    since = request.args.get("since")
    if since and since == store.revision():
        return model_response(StateResponse(revision=since, unchanged=True))
    return model_response(store.snapshot(request.args.get("today")))


@app.route("/api/tasks/done")
def done_tasks() -> Response:
    """Finished tasks, newest first, 200 at a time; ``?before=<completed_at>`` continues past the ones you have."""
    tasks, more = store.done_before(request.args.get("before"), DONE_PAGE_SIZE)
    return model_response(TasksPage(tasks=tuple(tasks), more=more))


@app.route("/api/tasks/deleted")
def deleted_tasks() -> Response:
    """The recently deleted tasks, which are kept for 30 days and can be restored."""
    return model_response(TasksPage(tasks=tuple(store.deleted_tasks())))


@app.route("/api/tasks", methods=["POST"])
def add_task() -> Response:
    """Add a task. Only the title is needed; it goes to the first list, with no date, unless you say otherwise."""
    body = parse_request_body(NewTask)
    return model_response(store.add_task(body.title, body.list, body.due, body.notes, body.repeat, body.id, body.source), 201)


@app.route("/api/tasks/<task_id>", methods=["PATCH"])
def edit_task(task_id: str) -> Response:
    """Change a task's title, notes, list, due day, repeat or position. Send only what changes; ``due: null`` clears the date."""
    return model_response(store.edit_task(task_id, parse_request_body(TaskEdit)))


@app.route("/api/tasks/<task_id>", methods=["DELETE"])
def delete_task(task_id: str) -> Response:
    """Delete a task. It is kept in the recently deleted for 30 days."""
    return model_response(store.delete_task(task_id))


@app.route("/api/tasks/<task_id>/restore", methods=["POST"])
def restore_task(task_id: str) -> Response:
    """Bring a deleted task back as it was."""
    return model_response(store.restore_task(task_id))


@app.route("/api/tasks/<task_id>/complete", methods=["POST"])
def complete_task(task_id: str) -> Response:
    """Check a task off, or bring it back with ``done: false``. A repeating task leaves its next occurrence behind."""
    body = parse_request_body(Completion)
    task, follow_up = store.set_done(task_id, body.done, body.today)
    return model_response(Completed(task=task, next=follow_up))


@app.route("/api/samples/clear", methods=["POST"])
def clear_samples() -> Response:
    """Clear the example tasks from the first run. They go to the recently deleted, like any deleted task."""
    return model_response(SamplesCleared(ids=tuple(store.clear_samples())))


# ---------- Do it for me ----------


def _list_name(task: Task, lists: list[TaskList]) -> str:
    return next((candidate.name for candidate in lists if candidate.id == task.list), "")


def _task_url(task_id: str) -> str:
    return f"http://127.0.0.1:{PORT}/api/tasks/{task_id}"


@app.route("/api/tasks/<task_id>/handoff", methods=["POST"])
def hand_off(task_id: str) -> Response:
    """Hand a task to an agent. Answers the message to send to a chat so an agent does it."""
    note = parse_request_body(Handoff).note
    task, lists = store.hand_off(task_id, note)
    message = handoff.chat_message(task, _list_name(task, lists), note.strip(), _task_url(task.id) + "/brief")
    return model_response(HandoffResponse(task=task, message=message))


@app.route("/api/tasks/<task_id>/brief")
def brief(task_id: str) -> Response:
    """What the agent doing a task reads first: the task, and how to report progress on it."""
    task, lists = store.get_task(task_id)
    return Response(handoff.brief(task, _list_name(task, lists), _task_url(task.id) + "/agent"), mimetype="text/plain")


def _agent_report() -> AgentReport:
    """The report in the request, sent as JSON or as plain form fields (what curl's ``-d`` sends)."""
    fields = request.form.to_dict() if request.form else request.get_json(force=True, silent=True)
    if not isinstance(fields, dict):
        raise InvalidRequestBodyError("send status and text, as JSON or as form fields")
    try:
        return AgentReport.model_validate(fields)
    except ValidationError as error:
        problem = error.errors()[0]
        raise InvalidRequestBodyError(f"{'.'.join(str(part) for part in problem['loc'])}: {problem['msg']}") from error


@app.route("/api/tasks/<task_id>/agent", methods=["POST"])
def agent_report(task_id: str) -> Response:
    """The agent doing a task says where it stands. ``done`` also checks the task off.

    Send ``status`` (working, needs_you, done or failed), a one-line ``text`` for the person, and ``chat`` (the id
    of the chat you are working in), as JSON or as form fields.
    """
    report = _agent_report()
    return model_response(store.agent_report(task_id, report.status, report.text, report.chat))


@app.route("/api/tasks/<task_id>/agent", methods=["DELETE"])
def agent_clear(task_id: str) -> Response:
    """Take a task back from the agent: the list stops showing its status."""
    return model_response(store.agent_clear(task_id))


# ---------- lists ----------


@app.route("/api/lists", methods=["POST"])
def add_list() -> Response:
    """Add a list."""
    body = parse_request_body(NewList)
    return model_response(store.add_list(body.name, body.color), 201)


@app.route("/api/lists/<list_id>", methods=["PATCH"])
def edit_list(list_id: str) -> Response:
    """Rename a list or change its colour."""
    body = parse_request_body(ListEdit)
    return model_response(store.edit_list(list_id, body.name, body.color))


@app.route("/api/lists/<list_id>", methods=["DELETE"])
def delete_list(list_id: str) -> Response:
    """Delete a list. Its tasks move to the first list that remains."""
    return model_response(ListDeleted(id=list_id, moved_to=store.delete_list(list_id)))


# ---------- plumbing every app carries ----------


@app.route("/_csp-report", methods=["POST"])
def content_security_policy_report() -> Response:
    """Where the browser reports what the page's security policy blocked."""
    body = request.get_json(force=True, silent=True)
    report = body.get("csp-report") if isinstance(body, dict) else None
    if not isinstance(report, dict):
        return Response(status=204)
    blocked, page, source, directive, line, sample = (
        str(report.get(key, ""))[:500]
        for key in ("blocked-uri", "document-uri", "source-file", "effective-directive", "line-number", "script-sample")
    )
    # A block caused by a browser extension is the policy doing its job and is not logged.
    if blocked.startswith(BROWSER_EXTENSION_SCHEMES) or source.startswith(BROWSER_EXTENSION_SCHEMES):
        return Response(status=204)
    # An inline script or style is reported as "inline": say where it is and how it starts instead.
    where = f" at {source}:{line}" if source and line else ""
    starting = f" starting {sample!r}" if sample else ""
    remedy = (
        "add its inline_script_source to CONTENT_SECURITY_POLICY if the page needs it"
        if blocked == "inline"
        else "add its origin to CONTENT_SECURITY_POLICY if the page needs it"
    )
    logger.error(
        "Content-Security-Policy blocked {!r} on {!r} ({}){}{}; {}", blocked, page, directive, where, starting, remedy
    )
    return Response(status=204)


@app.route("/_static/<basename>")
def shell_module(basename: str) -> Response:
    """One of the two browser-side modules the workspace shell builds and every app serves from its own origin."""
    # The two shell-built modules and nothing else: a name that is not one of them is a 404, so this route can
    # never read outside that directory.
    if basename not in SHELL_STATIC_MODULE_NAMES:
        abort(404)
    module_path = SHELL_STATIC_MODULES_DIR / basename
    if not module_path.is_file():
        abort(404)
    # Flask resolves a relative path against the app's own directory, not the cwd.
    return send_file(module_path.absolute(), mimetype="text/javascript")


@app.route("/health")
def health() -> Response:
    """Whether the app is up."""
    return model_response(HealthResponse(status="ok"))


def main() -> None:
    setup_logging()
    run_simple("127.0.0.1", PORT, app, threaded=True, use_reloader=False, use_debugger=False)


if __name__ == "__main__":
    main()
