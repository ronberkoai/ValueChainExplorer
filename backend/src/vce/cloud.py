"""The app on Cloudflare's free plan, refreshed by GitHub Actions (`vce cloud`, .github/workflows/publish.yml).

A runner starts empty each time, so the database and Damodaran's files are kept in Workers KV between runs: `pull` brings
them, `push` stores them. The same namespace carries what the Worker (cloudflare/) shows of the refreshes and the brief, and
what the user follows with the brief's settings (MINE), which it writes there for the SEC step and for `brief`. The watchlists
themselves live in the Worker's own storage. The log of a run is public: nothing here prints what is followed.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import sqlite3
import tarfile
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx

from . import brief, config, db, mail, refresh, user

API = "https://api.cloudflare.com/client/v4"
NAMESPACE = "value-chain-explorer"
CHUNK = 20 * 1024 * 1024  # a KV value holds at most 25 MiB
STATE, REFRESH, MINE, BRIEF = "state", "refresh", "mine", "brief"  # keys
FOLLOW = "follow"  # the followed tickers alone, as the Worker wrote them before there was MINE
DB, DAMODARAN = "vce.sqlite3", "damodaran/"  # names in the archive


class CloudError(RuntimeError):
    pass


class KV:
    """The app's Workers KV namespace, through Cloudflare's API; made the first time."""

    def __init__(self, account: str, token: str, request: Callable[..., httpx.Response] = httpx.request):
        self._base = f"{API}/accounts/{account}/storage/kv/namespaces"
        self._token, self._request = token, request
        self.id = self._namespace()

    def _call(self, method: str, url: str, **kw: Any) -> httpx.Response:
        for last in (False, False, True):
            try:
                r = self._request(method, url, headers={"Authorization": f"Bearer {self._token}"}, timeout=120, **kw)
            except httpx.TransportError as e:
                if last:
                    raise CloudError(f"No answer from Cloudflare ({type(e).__name__}).") from None
                continue
            if r.status_code < 500 or last:
                break
        if r.status_code >= 400 and not (r.status_code == 404 and method == "GET"):
            try:
                why = "; ".join(e["message"] for e in r.json()["errors"])
            except (ValueError, KeyError, TypeError):
                why = ""
            raise CloudError(f"Cloudflare refused a request ({r.status_code}). {why}".strip())
        return r

    def _namespace(self) -> str:
        page = 1
        while True:
            r = self._call("GET", self._base, params={"per_page": 100, "page": page})
            if r.status_code == 404:
                raise CloudError("Cloudflare doesn't know this account: check CLOUDFLARE_ACCOUNT_ID.")
            rows = r.json()["result"]
            if found := next((n["id"] for n in rows if n["title"] == NAMESPACE), None):
                return found
            if len(rows) < 100:
                return self._call("POST", self._base, json={"title": NAMESPACE}).json()["result"]["id"]
            page += 1

    def _url(self, key: str) -> str:
        return f"{self._base}/{self.id}/values/{key}"

    def get(self, key: str) -> bytes | None:
        r = self._call("GET", self._url(key))
        return None if r.status_code == 404 else r.content

    def put(self, key: str, value: bytes) -> None:
        self._call("PUT", self._url(key), content=value)

    def delete(self, key: str) -> None:
        self._call("DELETE", self._url(key))

    def json(self, key: str) -> Any:
        v = self.get(key)
        return json.loads(v) if v else None


# --------------------------------------------------------------------------- the data


def push(kv: KV, con: sqlite3.Connection, damodaran: Path) -> str:
    """Store the database and Damodaran's files. The stored copy before this one is kept, older ones go."""
    if (ok := con.execute("PRAGMA quick_check").fetchone()[0]) != "ok":
        raise CloudError(f"The database is damaged, so it was not stored: {ok}")
    with tempfile.TemporaryDirectory() as d:
        copy = Path(d) / DB
        con.execute("VACUUM INTO ?", (str(copy),))
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:xz", preset=3) as tar:
            tar.add(copy, DB)
            for f in sorted(damodaran.glob("*")) if damodaran.is_dir() else ():
                if f.is_file():
                    tar.add(f, DAMODARAN + f.name)
    body = buf.getvalue()
    digest = hashlib.sha256(body).hexdigest()
    before = kv.json(STATE) or {"copies": []}
    copies = [c for c in before["copies"] if c["sha256"] != digest]
    keys = [f"state-{digest[:16]}-{i}" for i in range(-(-len(body) // CHUNK))]
    for i, key in enumerate(keys):
        kv.put(key, body[i * CHUNK : (i + 1) * CHUNK])
    kept = [{"keys": keys, "sha256": digest, "at": user.now()}, *copies[:1]]
    kv.put(STATE, json.dumps({"copies": kept}).encode())  # last, so that it never names a missing part
    for c in copies[1:]:
        for key in c["keys"]:
            kv.delete(key)
    return f"Stored {len(body) / 1e6:.1f} MB."


def pull(kv: KV, db_path: Path, damodaran: Path) -> str:
    """Bring the stored data, if there is any. Stored data that can't be read is an error, never a fresh start."""
    state = kv.json(STATE)
    if not state:
        return "Nothing stored yet: this refresh loads everything."
    copy = state["copies"][0]
    parts = [kv.get(k) for k in copy["keys"]]
    if None in parts or hashlib.sha256(body := b"".join(parts)).hexdigest() != copy["sha256"]:
        raise CloudError(f"The stored data of {copy['at']} is incomplete.")
    db_path.parent.mkdir(parents=True, exist_ok=True)
    damodaran.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(body), mode="r:xz") as tar:
        for m in tar:
            to = db_path if m.name == DB else damodaran / Path(m.name).name
            to.write_bytes(tar.extractfile(m).read())
    return f"Loaded the data stored at {copy['at']}."


def follow(kv: KV, mine: sqlite3.Connection) -> str | None:
    """What the user follows, on one list, and the brief's settings. `vce refresh` asks the SEC about the companies directly.
    Returns the app's address, when the Worker has noted it."""
    noted = kv.json(MINE) or {"items": [[user.COMPANY, t] for t in kv.json(FOLLOW) or []]}
    lid = user.lists(mine)[0]["id"]
    for kind, id_ in noted["items"]:
        user.follow(mine, lid, kind, id_)
    if noted.get("brief"):
        brief.change_settings(mine, noted["brief"])
    return noted.get("url")


def make_brief(kv: KV, con: sqlite3.Connection, send: Callable[..., None] = mail.send, at: str | None = None) -> str:
    """Bring the brief and the alerts up to date, and send what is due. Run once the pages with the new figures are out, so
    that the links in an email lead to them."""
    mine = user.connect(":memory:")
    url = follow(kv, mine)
    if state := kv.json(BRIEF):
        user.put(mine, brief.STATE, state)
    store = lambda: kv.put(BRIEF, json.dumps(user.get(mine, brief.STATE)).encode())  # noqa: E731
    brief.run(con, mine, at)
    store()  # before sending: an email that fails must not lose the brief
    try:
        return mail.deliver(mine, url, post=send, at=at)
    except mail.NotSent as e:
        return f"::warning::The email was not sent. {e}"
    finally:
        store()


# --------------------------------------------------------------------------- what the app shows of the refreshes


def started(kv: KV, cause: str) -> None:
    """Note that a run started, instead of the note the Worker made when the button was pressed."""
    runs = [r for r in (kv.json(REFRESH) or {"runs": []})["runs"] if r["status"] != refresh.RUNNING]
    run = {"id": max((r["id"] for r in runs), default=0) + 1, "cause": cause, "started": user.now(), "finished": None}
    kv.put(REFRESH, json.dumps({"runs": [{**run, "status": refresh.RUNNING, "steps": []}, *runs][:10]}).encode())


def failed(kv: KV) -> None:
    """The run broke off before its figures were published."""
    runs = (kv.json(REFRESH) or {"runs": []})["runs"]
    for r in runs:
        if r["status"] == refresh.RUNNING:
            r["status"] = refresh.STOPPED
    kv.put(REFRESH, json.dumps({"runs": runs}).encode())


def finished(kv: KV, con: sqlite3.Connection) -> None:
    kv.put(REFRESH, json.dumps({"runs": refresh.runs(con)}).encode())


# --------------------------------------------------------------------------- the command


def wrangler_config(kv_id: str, repository: str, template: dict[str, Any]) -> dict[str, Any]:
    """cloudflare/wrangler.json with what differs by account."""
    return {
        **template,
        "kv_namespaces": [{"binding": "KV", "id": kv_id}],
        "vars": {**template.get("vars", {}), "REPOSITORY": repository},
    }


def command(what: str) -> str:
    account, token = os.environ.get("CLOUDFLARE_ACCOUNT_ID"), os.environ.get("CLOUDFLARE_API_TOKEN")
    if not account or not token:
        raise CloudError("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.")
    kv = KV(account.strip(), token.strip())
    if what == "pull":
        text = pull(kv, config.db_path(), config.damodaran_dir())
        follow(kv, user.connect(config.user_db_path()))
        return text
    if what == "push":
        return push(kv, db.connect(config.db_path()), config.damodaran_dir())
    if what == "config":
        folder = config.ROOT / "cloudflare"
        template = json.loads((folder / "wrangler.json").read_text(encoding="utf-8"))
        made = wrangler_config(kv.id, os.environ.get("GITHUB_REPOSITORY", ""), template)
        (folder / "wrangler.deploy.json").write_text(json.dumps(made, indent=2), encoding="utf-8")
        return "Wrote cloudflare/wrangler.deploy.json."
    if what == "brief":
        try:
            return make_brief(kv, db.connect(config.db_path()))
        except CloudError:
            raise
        except Exception as e:  # its text could name what is followed
            raise CloudError(f"The brief could not be made ({type(e).__name__}).") from None
    if what == "started":
        started(
            kv,
            {"schedule": "schedule", "workflow_dispatch": "button"}.get(
                os.environ.get("GITHUB_EVENT_NAME", ""), "command"
            ),
        )
    elif what == "failed":
        failed(kv)
    else:
        finished(kv, db.connect(config.db_path()))
    return f"Noted: {what}."
