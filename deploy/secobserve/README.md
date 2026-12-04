# SecObserve for the factory

[SecObserve](https://github.com/SecObserve/SecObserve) (BSD-3, v1.67.0) owns the
security findings of every factory repository. It runs on zotac2080 from
`~/secobserve`, a copy of this directory. The Workboard plugin reads it and
never writes to it; triage happens in the SecObserve UI.

- UI: `https://zotac2080.tail974337.ts.net:10443` (tailnet only)
- API: `https://zotac2080.tail974337.ts.net:10444/api`
- Ports 443 and 8443 on zotac2080 belong to the Open WebUI and n8n Traefik
  proxies; do not serve anything else there.

## Files

| File                                       | Job                                                                                                                                                                                                                                                                              |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose.yaml`                             | Frontend, backend and Postgres, bound to 127.0.0.1, with memory limits                                                                                                                                                                                                           |
| `install.sh`                               | Generates `.env` secrets once, starts the stack, applies the Tailscale serve routes and the systemd timers. Safe to re-run; it is also the upgrade path (bump `VERSION`)                                                                                                         |
| `soctl.py`                                 | `bootstrap-reader` (the Workboard's read-only service account and token), `onboard <board> <owner/repo>` (product, Upload token, `repos.conf` line), `upload <board> <file> <service>`                                                                                           |
| `onboard-product.sh`                       | `soctl.py onboard` plus a first scan. The Security stage of `~/.config/openclaw-deploy/workboard-project-setup.sh` calls it for every new project                                                                                                                                |
| `scan.sh [board...]`                       | Nightly (01:30 UTC): Semgrep `p/default`, Trivy filesystem and config, Betterleaks, Bandit (Python repos, B101 skipped), zizmor (repos with workflows) on `main` of each `repos.conf` entry                                                                                      |
| `agent-audit.sh [board]`, `agent-audit.md` | Sunday to Wednesday 03:00 UTC: `claude -p` with the brief audits the next repository in `repos.conf`, proves flaws with tests in a throwaway clone and imports SARIF as scanner `agent-audit`. Proven findings carry a severity; leads import as Unknown and never fail the gate |
| `backup.sh`                                | Nightly (00:45 UTC) `pg_dump` into `backups/`, last 7 kept                                                                                                                                                                                                                       |
| `systemd/`                                 | The three services and timers, installed system-wide with `User=frogger` (frogger has no linger on zotac2080)                                                                                                                                                                    |

State on zotac2080 that is not in this directory: `.env` (secrets, mode 600),
`tokens/` (one Upload token per product, the `workboard-reader` token),
`repos.conf`, `audit-rotation`, `repos/` (scan clones), `out/` (last reports
and logs), `backups/`.

## How findings flow

1. Each import is scoped by product, branch `main` and report file name.
   SecObserve resolves what a scanner no longer reports under the same file
   name, so the names in `scan.sh` must not change.
2. The product's security gate fails on any active critical or high finding
   on `main`.
3. The Workboard polls every 30 minutes and keeps one `triage` card per
   product, scanner and rule that fails the gate (`[SEC-nn]` titles). It
   comments when locations change or the finding resolves, and never changes
   a card's status.

## Operating it

```bash
ssh frogger@100.84.4.72
cd ~/secobserve
bash install.sh                       # install, upgrade, re-apply routes and timers
bash scan.sh lindra                   # scan one board now
bash agent-audit.sh glovebox          # audit one board now (costs Claude usage)
systemctl list-timers 'secobserve-*'
journalctl -u secobserve-scan -n 50
```

The admin password is `SO_ADMIN_PASSWORD` in `.env`. `backups/env` holds a copy of `.env`, because a dump cannot be read without its `SO_FIELD_ENCRYPTION_KEY`. Restore a backup with
`docker compose --env-file .env exec -T postgres pg_restore -U secobserve -d secobserve --clean < backups/<file>`.

## Known gaps

- The agent audit runs `claude -p` as frogger with Docker allowed, because
  the repositories' tests run in Docker. Docker access is root-equivalent, so
  a prompt injection in a scanned repository could act as root on zotac2080.
  The call ignores the repository's own Claude settings, hooks and MCP servers
  (`--setting-sources user --strict-mcp-config`) and stops after two hours.
- Any SecObserve account can create products, the read-only
  `workboard-reader` included. The Workboard only sends GET requests.
- Private repositories clone with frogger's `gh` login on zotac2080, which has
  more than read access.
- Semgrep's Swift coverage is thin (murmur, voice-diary `ios/`), and a Python
  repository without a lockfile gives Trivy no dependencies to check.
- Agent-audit findings are matched across weeks by rule name and location; a
  moved line shows as one resolved and one new finding.
- SecObserve has one core maintainer. If it stalls, DefectDojo is the fallback;
  the Workboard's SecObserve client is the only code that would change.
