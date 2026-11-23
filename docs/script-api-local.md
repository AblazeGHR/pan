# Local script API profile (Windows)

This optional profile is disabled until an owner creates it. It uses the
dedicated local-only IPC, not the general plugin pipe, a network HTTP credential or browser login.
It does not change Agent, Browser, QQ or WeChat permissions. The supported
secret storage is Windows user-scoped DPAPI and owner-only ACL; other platforms
fail closed. As with the existing local IPC and DPAPI contract, this isolates
other OS users, not malicious processes running as the same user. Do not expose
the pipe or locator through a reverse proxy or remote transport. Each Windows
pipe instance is created with `PIPE_REJECT_REMOTE_CLIENTS` and an owner-only
security descriptor. The general plugin pipe rejects the script operation.

Create an owner-controlled policy JSON file outside Git, using exact Session
IDs appropriate to this particular watcher. The list below is the complete
watcher set; remove writes or individual reads that are not needed. A Session
list cannot be replaced by a wildcard.

```json
{
  "enabled": true,
  "sessions": ["ses_replace_with_owned_id"],
  "rules": [
    {"method":"GET", "path":"/api/automation/events"},
    {"method":"GET", "path":"/api/list"},
    {"method":"GET", "path":"/api/sessions"},
    {"method":"GET", "path":"/api/sessions/{sessionId}"},
    {"method":"GET", "path":"/api/sessions/{sessionId}/worker/delayed-restart"},
    {"method":"POST", "path":"/api/sessions/{sessionId}/worker/delayed-restart"},
    {"method":"POST", "path":"/api/sessions/wake"}
  ]
}
```

For the rotation watcher, a separate explicit mode can include newly created
Codex Sessions without editing IDs. Replace the `sessions` line above with
`"sessions": [], "targetMode": "codex",` and retain only the enumerated
rules needed by the watcher. This grants those operations for **all** current
and future Sessions whose server registry adapter is Codex, including offline
ones; the watcher itself selects online idle/running Workers and only wakes a
qualifying limit target. The server re-evaluates the registry on each request.
Other adapters and deleted Sessions are excluded. This mode cannot be combined
with fixed IDs, and it is not a general adapter selector or wildcard.

From the reviewed checkout, with an explicit Pan **data directory** and a
private policy file, initialize once as the OS user running Pan and the watcher:

```powershell
python -m packages.web.script_auth init --data-dir <pan-data-dir> --profile codex-watcher --policy <private-policy.json>
```

The helper creates a random credential without displaying it; the server-side
profile keeps its digest and the client file is DPAPI encrypted. Neither token
nor administrator Bearer belongs in argv, logs, Git or the Job environment.
Only the local owner should edit the private profile's policy. Changes are read
on each call, so disabling the profile or removing a rule takes effect on the
next request. Invalid settings fail closed. To revoke without finding a token:

```powershell
python -m packages.web.script_auth revoke --data-dir <pan-data-dir> --profile codex-watcher
```

The standalone watcher explicitly selects IPC instead of HTTP:

```powershell
python scripts/codex_limit_rotate.py --script-profile codex-watcher --script-data-dir <pan-data-dir> --ledger <private-ledger.json> --bridge-data <cc-switch-bridge-data>
```

It defaults to observation; `--execute` enables effects. An IPC denial never
falls back to the existing Bearer HTTP mode. Event reads are bounded and filter
out unbound/other-Session and non-structured-quota events while retaining the upstream cursor.
Only bounded identity and structured quota fields are returned; raw observation
and arbitrary event payload fields are excluded. Inventory
and details are restricted to the configured Sessions and projected to the
watcher's required fields. The IPC profile does not change cc-switch permissions
or prove Worker binding or Wake consumption. Review the retained ledger and
unknown effects before operating an existing watcher.
