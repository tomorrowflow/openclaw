#!/usr/bin/env python3
"""SecObserve admin and upload helper for the factory. Standard library only.

  soctl.py bootstrap-reader          service account `workboard-reader` (instance role Reader)
                                     and its API token in tokens/workboard-reader.token
  soctl.py onboard <board> <owner/repo>
                                     product <board>, its Upload token, a repos.conf line
  soctl.py upload <board> <file> <service>
                                     import one report into <board> on branch main

Every command is safe to re-run. No secret is printed.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

HOME = Path(os.environ.get("SECOBSERVE_HOME", Path.home() / "secobserve"))
API = os.environ.get("SECOBSERVE_LOCAL_API", "http://127.0.0.1:18301/api")
TOKENS = HOME / "tokens"
REPOS_CONF = HOME / "repos.conf"
READER = "workboard-reader"
ROLE_READER, ROLE_UPLOAD = 1, 2


def env() -> dict[str, str]:
    pairs = (line.strip().split("=", 1) for line in (HOME / ".env").read_text().splitlines() if "=" in line)
    return dict(pairs)


def request(method: str, path: str, auth: str | None, body: dict | None = None,
            raw: bytes | None = None, content_type: str = "application/json") -> dict | list:
    headers = {"Content-Type": content_type}
    if auth:
        headers["Authorization"] = auth
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(API + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=600) as resp:
            text = resp.read()
    except urllib.error.HTTPError as err:
        sys.exit(f"{method} {path} failed: HTTP {err.code} {err.read()[:400].decode(errors='replace')}")
    return json.loads(text) if text else {}


def admin_jwt() -> str:
    result = request("POST", "/authentication/authenticate/", None,
                     {"username": "admin", "password": env()["SO_ADMIN_PASSWORD"]})
    return f"JWT {result['jwt']}"


def write_secret(path: Path, value: str) -> None:
    TOKENS.mkdir(mode=0o700, exist_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as handle:
        handle.write(value + "\n")


def find_one(auth: str, path: str, **filters: str) -> dict | None:
    query = "&".join(f"{k}={urllib.request.quote(v)}" for k, v in filters.items())
    results = request("GET", f"{path}?{query}&page_size=100", auth)["results"]
    key, value = next(iter(filters.items()))
    return next((row for row in results if row.get(key) == value), None)


def bootstrap_reader() -> None:
    auth = admin_jwt()
    user = find_one(auth, "/users/", username=READER)
    if user is None:
        user = request("POST", "/users/", auth, {
            "username": READER, "full_name": "Workboard (read-only)",
            "is_service_account": True, "instance_role": ROLE_READER,
        })
        print(f"created service account {READER}")
    token_file = TOKENS / f"{READER}.token"
    if token_file.exists():
        print(f"token already in {token_file}")
        return
    created = request("POST", "/authentication/create_user_api_token/", auth, {
        "username": "admin", "password": env()["SO_ADMIN_PASSWORD"],
        "name": "workboard", "user": user["id"],
    })
    write_secret(token_file, created["token"])
    print(f"wrote {token_file}")


def onboard(board: str, repo: str) -> None:
    auth = admin_jwt()
    product = find_one(auth, "/products/", name=board)
    if product is None:
        product = request("POST", "/products/", auth, {
            "name": board,
            "description": f"https://github.com/{repo}",
            "repository_prefix": f"https://github.com/{repo}/blob/main",
        })
        print(f"created product {board} (id {product['id']})")
    else:
        print(f"product {board} exists (id {product['id']})")
    token_file = TOKENS / f"{board}.upload"
    if not token_file.exists():
        created = request("POST", "/product_api_tokens/", auth,
                          {"product": product["id"], "role": ROLE_UPLOAD, "name": "zotac-scan"})
        write_secret(token_file, created["token"])
        print(f"wrote {token_file}")
    line = f"{board} {repo}"
    lines = REPOS_CONF.read_text().splitlines() if REPOS_CONF.exists() else []
    if not any(existing.split()[:1] == [board] for existing in lines):
        REPOS_CONF.write_text("\n".join([*lines, line]) + "\n")
        print(f"added '{line}' to {REPOS_CONF}")


def upload(board: str, file: str, service: str) -> None:
    token = (TOKENS / f"{board}.upload").read_text().strip()
    boundary = uuid.uuid4().hex
    fields = {"product_name": board, "branch_name": "main", "service": service}
    parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
             for k, v in fields.items()]
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{Path(file).name}"\r\n'
                 "Content-Type: application/octet-stream\r\n\r\n".encode() + Path(file).read_bytes() + b"\r\n")
    body = b"".join(parts) + f"--{boundary}--\r\n".encode()
    result = request("POST", "/import/file_upload_observations_by_name/", f"APIToken {token}",
                     raw=body, content_type=f"multipart/form-data; boundary={boundary}")
    print(f"{board} {Path(file).name}: new {result.get('observations_new')}, "
          f"updated {result.get('observations_updated')}, resolved {result.get('observations_resolved')}")


def main(argv: list[str]) -> None:
    commands = {"bootstrap-reader": (bootstrap_reader, 0), "onboard": (onboard, 2), "upload": (upload, 3)}
    if not argv or argv[0] not in commands or len(argv) - 1 != commands[argv[0]][1]:
        sys.exit(__doc__)
    fn, _ = commands[argv[0]]
    fn(*argv[1:])


if __name__ == "__main__":
    main(sys.argv[1:])
