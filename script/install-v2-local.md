# Local OpenCode V2 installer

Run the installer from the canonical OMO checkout. The build reads committed source only.

| Mode | Effect |
| --- | --- |
| No arguments | Build and activate on Port in the calling shell. Use an independent terminal. |
| `--build-only` | Stage the host and OMO artifacts. Print the receipt path. Do not restart a service. |
| `--activate-built EVIDENCE` | Validate the exact-HEAD receipt and activate in the calling shell. Use an independent terminal. |
| `--activate-built-detached EVIDENCE [dev]` | Validate the receipt and submit activation to a transient user unit. Port is the default; `dev` requires a running, independently provisioned Dev service and private OMO and host paths. |

The optional `--migration-backup` flag is allowed only on standard detached port activation. After the drained stop, it creates a private 0700 rollback snapshot under the activation evidence directory: a SQLite-native backup of `opencode-local.db`, a read-only integrity check, and a verified stopped-state blob copy or explicit absence marker. It is off by default and never runs on build-only, normal activation, or Dev activation. If verification fails after the replacement attempts to start, the worker leaves it stopped with the matched backups in place. It does not run the old binary against possibly migrated data.

Every stop drains first: the installer runs `opencode service stop --drain N` (600 seconds unless `--drain-seconds=N` comes before the mode), so the server starts no new model step and lets the steps in flight finish. Their sessions continue by themselves after the restart. If the steps do not finish in time, or the running server predates drains, the installer changes nothing and exits non-zero with the sessions still in flight. `--unprotected-restart` stops without a drain and can cut model responses. From an OpenCode session use `--build-only`, then `--activate-built-detached EVIDENCE`: the submitting tool call returns before the worker drains. The default and `--activate-built` modes refuse to run inside the service they stop, because a drain would wait for the tool call that runs the installer.

The calling session is interrupted by the restart and receives the service’s restart message afterwards. Save the unit name and log path printed by the detached mode. Submission is not activation success; inspect the final exit and rollback status in that log. A concurrent installer is refused.

The detached worker captures the incumbent service environment from procfs before it stops the service. It passes the NUL-delimited entries through an anonymous pipe and starts the replacement with the exact environment. The comparison reports sorted names and `same` or `differs`; it does not report values or hashes. Except for that post-migration failure case, the worker restores the prior artifacts and starts the old executable with the same snapshot.

The unit uses `ExitType=cgroup` so the daemon outlives the installer shell. It still responds to the launcher's `service stop`. Do not use `systemctl stop` as part of a normal activation; it would also stop the service in the unit.
