# Local OpenCode V2 installer

Run the installer from the canonical OMO checkout. The build reads committed source only.

| Mode | Effect |
| --- | --- |
| No arguments | Build and activate on Port in the calling shell. Use an independent terminal. |
| `--build-only` | Stage the host and OMO artifacts. Print the receipt path. Do not restart a service. |
| `--activate-built EVIDENCE` | Validate the exact-HEAD receipt and activate in the calling shell. Use an independent terminal. |
| `--activate-built-detached EVIDENCE [dev]` | Validate the receipt and submit activation to a transient user unit. Port is the default; `dev` requires a running, independently provisioned Dev service and private OMO and host paths. |

The optional `--migration-backup` flag is only for standard detached activation. Standard TUI windows can stay open. The worker removes execute permission from the canonical host image before the drain. Running clients and the incumbent keep their mapped images, but clients cannot start another daemon from that path. The worker drains through a verified private copy of the incumbent.

After the incumbent exits, the worker reserves the managed-service port before taking the snapshot. Both host builds must bind this port before opening the application database. If another contender already has the port, the worker does not take a snapshot or start the candidate. Do not start a separate server or writer against the same data root during activation.

The rollback pair is in the private `previous/application-state` directory. It contains reflink copies of the stopped database and its WAL, if present, and a clone of the blob directory whose file contents the worker compares with the source while the service is stopped. SQLite checkpoints and checks only the private copy, after the candidate serves and before it is published, so the outage does not include that check (about 100 seconds for a 13 GB database). If the check fails, the worker treats it as a failure after candidate startup. Filesystems that cannot reflink fail closed instead of falling back to an unbounded copy.

The worker starts the verified candidate from a private path and checks its registration, environment, and plugins. It publishes the candidate at the canonical path only after those checks pass. Before candidate startup, failure restores the old artifacts and executable access. After candidate startup, failure keeps the canonical old image fenced and retains the rollback pair. The worker drains only its own registered replacement; it does not force-stop it or automatically restore application data. Check for writes made after startup before deciding whether to restore the pair.

Every stop drains and hands off: the installer runs `opencode service stop --handoff --drain N --drain-report` (600 seconds unless `--drain-seconds=N` comes before the mode) with the verified candidate's CLI, because the incumbent's CLI may predate `--handoff`. The server starts no new model step and waits only for the model responses in flight. Steps that run tool calls do not hold the stop: the process daemon keeps their shell commands and terminals for the next server, full Code Mode scripts are saved and resume there, and the next server continues each interrupted turn. `stop.log` lists, with timestamps, the steps the drain waited for. If the responses do not finish in time, or the running server predates drains, the installer changes nothing and exits non-zero with the sessions still in flight. `--unprotected-restart` stops without a drain and can cut model responses.

The replacement must adopt the handoff within its lifetime of 120 seconds. The installer starts it with the ticket that the stop published beside the registration file, and the environment comparison ignores that ticket. A failed replacement is stopped with a handoff too, so the restored service adopts the terminals and saved scripts again. If the replacement never registered, nothing stops it, and the restored service adopts the incumbent's ticket while it is still current. From an OpenCode session use `--build-only`, then `--activate-built-detached EVIDENCE`: the submitting tool call returns before the worker drains. The default and `--activate-built` modes refuse to run inside the service they stop, because a drain would wait for the tool call that runs the installer.

The calling session is interrupted by the restart and receives the service’s restart message afterwards. Save the unit name and log path printed by the detached mode. Submission is not activation success; inspect the final exit and rollback status in that log. A concurrent installer is refused.

The detached worker captures the incumbent service environment from procfs before it stops the service. It passes the NUL-delimited entries through an anonymous pipe and starts the replacement with the exact environment. The comparison reports sorted names and `same` or `differs`; it does not report values or hashes. Except for that post-migration failure case, the worker restores the prior artifacts and starts the old executable with the same snapshot.

The unit uses `ExitType=cgroup` so the daemon outlives the installer shell. It still responds to the launcher's `service stop`. Do not use `systemctl stop` as part of a normal activation; it would also stop the service in the unit.
