import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const installer = readFileSync(new URL("./install-v2-local.sh", import.meta.url), "utf8")
const activation = installer.match(/^printf '%s' "\$password" \|[^\n]*\n[\s\S]*?^' [^\n]*\|\| fail [^\n]+/m)?.[0]
const repo = resolve(import.meta.dir, "..")
const bun = Bun.which("bun")

type Reply = { readonly status: number; readonly body: string; readonly refused?: boolean }
const agents = ["sisyphus", "hephaestus", "prometheus", "atlas"].map((id) => ({ id }))
const ready = { status: 200, body: JSON.stringify({ data: agents }) }
const credential = "fixture-private-credential"

async function runActivation(replies: readonly Reply[], cwd = repo, profile: "port" | "dev" = "port") {
  if (!activation) throw new Error("Installer activation block missing")
  if (!bun) throw new Error("Bun executable missing")
  // Only the embedded client runs. The shell installer and live network are never executed.
  const target = profile === "dev" ? "http://127.0.0.1:49581" : "http://127.0.0.1:49375"
  const plugin = profile === "dev" ? "/fixture/private-dev-omo" : "/.omo/worktrees/omo-v2-dev"
  const fixture = `
    const replies = ${JSON.stringify(replies)}
    let requests = 0
    let agentRequests = 0
    let deadline
    let requestedDeadline
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    AbortSignal.timeout = (ms) => {
      requestedDeadline = ms
      deadline = timeout(1000)
      return deadline
    }
    globalThis.fetch = async (input, options) => {
      const url = new URL(input)
      if (url.origin !== ${JSON.stringify(target)} ||
          url.searchParams.get("location[directory]") !== "/fixture/workspace") {
        throw new Error("Unexpected activation target")
      }
      if (new Headers(options.headers).get("authorization") !==
          "Basic " + btoa("opencode:${credential}")) {
        return new Response("unauthorized", { status: 401 })
      }
      options.signal.throwIfAborted()
      requests++
      if (url.pathname.startsWith("/api/rpc/")) {
        return Response.json({ _tag: "RpcError", type: "rpc.unavailable" }, { status: 400 })
      }
      if (url.pathname === "/api/plugin") return Response.json({ data: [
        ${JSON.stringify(plugin)}, "/op/opencode-with-claude", "/oc-codex-multi-auth",
      ].map(path => ({ source: { type: "local", path }, state: { status: "active" } })) })
      if (url.pathname !== "/api/agent") throw new Error("Unexpected activation route")
      const reply = replies[Math.min(agentRequests++, replies.length - 1)]
      if (reply.refused) throw Object.assign(new TypeError("fixture"), { code: "ECONNREFUSED" })
      return new Response(reply.body, { status: reply.status })
    }
    process.on("exit", () => console.error("FIXTURE:" + JSON.stringify({
      requests, requestedDeadline, expired: deadline?.aborted, cwd: process.cwd(),
    })))
  `
  const command = activation.replace(" -e '", " -e '" + fixture)
  if (command === activation) throw new Error("Activation fixture injection failed")
  const child = Bun.spawn(
    [
      "/bin/bash",
      "-c",
      `
    set -o pipefail
    canonical_repo=$1
    repo=$2
    activation_url=$3
    evidence=$(mktemp -d)
    trap 'rm -rf -- "$evidence"' EXIT
    ws=/fixture/workspace
    password=$(</dev/stdin)
    fail() { exit 1; }
    ${command}
  `,
      "activation",
      repo,
      plugin,
      target,
    ],
    {
      cwd,
      env: { PATH: `${dirname(bun)}:/usr/bin:/bin`, TMPDIR: process.env.TMPDIR },
      stdin: new Blob([credential]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 3000,
    },
  )
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(stdout + stderr).not.toContain(credential)
  expect(stdout + stderr).not.toContain(btoa(`opencode:${credential}`))
  expect(child.signalCode).toBeNull()
  expect(stdout + stderr).toContain('"requestedDeadline":300000')
  return { code, stdout: stdout.split("\n").filter((line) => line.startsWith("OMO activation check:")).join("\n"), stderr: stdout + stderr }
}

test("accepts cold delayed activation only after every required primary agent loads", async () => {
  // given a cold catalog, then a catalog without atlas, then the complete one
  const replies = [
    { status: 200, body: JSON.stringify({ data: [] }) },
    { status: 200, body: JSON.stringify({ data: agents.slice(0, 3) }) },
    ready,
  ]
  // when the shipped client checks readiness
  const result = await runActivation(replies)
  // then it accepts the complete catalog before the deadline
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("primary agents 3")
  expect(result.stderr).toContain('"requests":6')
  expect(result.stderr).toContain('"expired":false')
})

test.each([
  ["authentication rejection", { status: 401, body: credential }],
  ["invalid JSON", { status: 200, body: credential }],
  ["invalid envelope", { status: 200, body: '{"data":{}}' }],
  ["invalid agent", { status: 200, body: '{"data":[null]}' }],
] as const)("fails immediately on %s", async (_name, reply) => {
  // given an actual error followed by a catalog that would otherwise succeed
  // when the shipped client checks readiness
  const result = await runActivation([reply, ready])
  // then it fails without retrying or disclosing credentials
  expect(result.code).toBe(1)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain('"requests":1')
  expect(result.stderr).toContain('"expired":false')
})

test("recovers from connection refusal and a transient HTTP response", async () => {
  const result = await runActivation([{ status: 0, body: "", refused: true }, { status: 503, body: credential }, ready])
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("primary agents 3")
  expect(result.stderr).toContain('"requests":4')
})

test("fails at the shared deadline when the plugin never loads", async () => {
  // given a valid catalog that permanently lacks the plugin
  // when the shipped client exhausts its deadline (accelerated only in this child)
  const result = await runActivation([{ status: 200, body: '{"data":[]}' }])
  // then the client exits itself at the deadline, without the child watchdog killing it
  expect(result.code).toBe(1)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain('"expired":true')
})

test("accepts a catalog without hephaestus, which OMO omits for models it does not support", async () => {
  // given the catalog of a config whose first hephaestus model is not a GPT model
  const catalog = agents.filter((agent) => agent.id !== "hephaestus")
  // when the shipped client checks readiness
  const result = await runActivation([{ status: 200, body: JSON.stringify({ data: catalog }) }])
  // then the loaded plugin passes on the first round
  expect(result.code).toBe(0)
  expect(result.stderr).toContain('"requests":2')
  expect(result.stderr).toContain('"expired":false')
})

test("resolves activation dependencies from the repo when invoked from a foreign cwd", async () => {
  // given a caller outside the repository
  // when the actual activation invocation runs from that directory
  const result = await runActivation([ready], "/")
  // then the client resolves zod and accepts the complete catalog in the repository
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("primary agents 3")
  expect(result.stderr).toContain(`"cwd":${JSON.stringify(repo)}`)
})


test("checks only the isolated Dev endpoint and plugin when activating Dev", async () => {
  const result = await runActivation([ready], repo, "dev")
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("primary agents 3")
})

const stopService = installer.match(/^stop_service\(\) \{\n[\s\S]*?^\}$/m)?.[0]

async function runStop(options: { readonly unprotected: boolean; readonly alive: boolean }) {
  if (!stopService) throw new Error("Installer stop_service missing")
  // A CLI or server that predates drains rejects --drain; any other stop succeeds. Only the function runs.
  const child = Bun.spawn(
    [
      "/bin/bash",
      "-c",
      `
    set -Eeuo pipefail
    drain_seconds=600
    unprotected=$1
    service_pid=$2
    evidence=/fixture
    registered_pid() { printf '%s\\n' "$service_pid"; }
    lab() {
      printf '%s: lab %s\\n' "\${lab_cli:-launcher}" "$*"
      [[ $* != *--drain* ]] || { printf 'unknown flag --drain\\n' >&2; return 1; }
    }
    ${stopService}
    stop_service
  `,
      "stop",
      options.unprotected ? "1" : "0",
      // This test process runs and may be signalled; a PID above the kernel maximum never runs.
      options.alive ? String(process.pid) : "4194305",
    ],
    { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe", timeout: 3000 },
  )
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
  return { code, calls: stdout.trim().split("\n") }
}

test("refuses to stop a running server that cannot drain unless an unprotected restart is requested", async () => {
  // The verified candidate's CLI runs every stop, because the incumbent's may predate --handoff.
  expect(await runStop({ unprotected: false, alive: true })).toEqual({
    code: 1,
    calls: ["/fixture/candidate/host-opencode: lab service stop --handoff --drain 600 --drain-report"],
  })
  expect(await runStop({ unprotected: true, alive: true })).toEqual({
    code: 0,
    calls: ["/fixture/candidate/host-opencode: lab service stop --handoff"],
  })
  // A registered process that is gone has nothing to stop, and a stop would discard the handoff it published.
  expect(await runStop({ unprotected: false, alive: false })).toEqual({ code: 0, calls: [""] })
})

const rollback = installer.match(/^rollback\(\) \{\n[\s\S]*?^\}$/m)?.[0]

test("rollback stops a replacement that cannot drain without a drain and restores the old build", async () => {
  if (!stopService || !rollback) throw new Error("Installer stop_service or rollback missing")
  const root = await mkdtemp(join(tmpdir(), "install-v2-rollback-"))
  try {
    await mkdir(join(root, "repo/dist"), { recursive: true })
    await mkdir(join(root, "evidence/previous/dist"), { recursive: true })
    await mkdir(join(root, "evidence/failed"), { recursive: true })
    await writeFile(join(root, "repo/dist/index.js"), "replacement")
    await writeFile(join(root, "evidence/previous/dist/index.js"), "previous")
    // Only the rollback runs: the replacement's drain fails, as when its HTTP hangs or resumed sessions stay busy.
    const child = Bun.spawn(
      [
        "/bin/bash",
        "-c",
        `
      root=$1
      service_pid=$2
      activation=1 profile=port operation=install drain_seconds=600 unprotected=0 host_swapped=0 stamp=test
      repo=$root/repo evidence=$root/evidence moved=(dist)
      registered_pid() { printf '%s\\n' "$service_pid"; }
      lab() {
        printf 'lab %s\\n' "$*" >>"$root/calls"
        [[ $* != *--drain* ]]
      }
      restart_service() { printf 'restart\\n' >>"$root/calls"; }
      ${stopService}
      ${rollback}
      (exit 7)
      rollback
    `,
        "rollback",
        root,
        String(process.pid),
      ],
      { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe", timeout: 3000 },
    )
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(code).toBe(7)
    expect((await readFile(join(root, "calls"), "utf8")).trim().split("\n")).toEqual([
      "lab service stop --handoff --drain 600 --drain-report",
      "lab service stop --handoff",
      "restart",
    ])
    expect(await readFile(join(root, "repo/dist/index.js"), "utf8")).toBe("previous")
    expect(await readFile(join(root, "evidence/failed/dist/index.js"), "utf8")).toBe("replacement")
    expect(await readFile(join(root, "evidence/rollback.log"), "utf8")).toContain("stopping it without a drain")
    expect(stderr).toContain("restored=1")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const underService = installer.match(/^runs_under_service\(\) \{\n[\s\S]*?^\}$/m)?.[0]
const submit = installer.match(/^if \[\[ \$operation == --activate-built-detached \]\]; then\n[\s\S]*?^\texit 0\nfi$/m)?.[0]
const mainStop = installer.match(/^old_pid=\$\(registered_pid 2>\/dev\/null\) \|\| old_pid=\n[\s\S]*?^fi$/m)?.[0]

async function runShell(script: string, ...args: string[]) {
  const child = Bun.spawn(["/bin/bash", "-c", script, "installer", ...args], {
    env: { PATH: "/usr/bin:/bin" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 3000,
  })
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
  return { code, stdout }
}

const verifyMigrationBackup = installer.match(/^verify_migration_backup\(\) \{\n[\s\S]*?^\}$/m)?.[0]

test("validates migration blobs by hash instead of id", async () => {
  if (!verifyMigrationBackup) throw new Error("Installer verify_migration_backup missing")
  const root = await mkdtemp(join(tmpdir(), "install-v2-backup-"))
  try {
    const runBackup = (hashFile: "present" | "missing") =>
      runShell(
        `
        tmp=$1
        evidence=$2
        mkdir -p "$tmp/blobs" "$evidence/previous"
        printf 'abc' >"$tmp/blobs/id-file"
        [[ $3 == present ]] && printf 'abc' >"$tmp/blobs/hash-file"
        sqlite3 "$tmp/opencode-local.db" "CREATE TABLE blob_v2 (id TEXT, hash TEXT, bytes INTEGER); INSERT INTO blob_v2 VALUES ('id-file', 'hash-file', 3);"
        fail() { printf '%s\\n' "$*"; exit 1; }
        migration_tmp=$tmp
        ${verifyMigrationBackup}
        verify_migration_backup
      `,
        join(root, hashFile),
        join(root, hashFile + "-evidence"),
        hashFile,
      )

    const valid = await runBackup("present")
    expect(valid.code).toBe(0)

    const missing = await runBackup("missing")
    expect(missing.code).toBe(1)
    expect(missing.stdout).toContain("Referenced blob is missing.")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test("recognizes a shell that runs inside the registered service", async () => {
  if (!underService) throw new Error("Installer runs_under_service missing")
  const check = (pid: string) =>
    runShell(`service_pid=$1; registered_pid() { [[ -n $service_pid ]] && printf '%s\\n' "$service_pid"; }; ${underService}; runs_under_service`, pid)
  // This test process is an ancestor of the shell, as the service is of a command an OpenCode session runs.
  expect((await check(String(process.pid))).code).toBe(0)
  const unrelated = Bun.spawn(["sleep", "5"])
  try {
    expect((await check(String(unrelated.pid))).code).toBe(1)
  } finally {
    unrelated.kill()
  }
  expect((await check("")).code).toBe(1)
})

test("the detached submission returns before anything drains or stops the service", async () => {
  if (!submit) throw new Error("Installer detached submission missing")
  const root = await mkdtemp(join(tmpdir(), "install-v2-submit-"))
  try {
    const result = await runShell(
      `
      root=$1
      service_pid=$2
      operation=--activate-built-detached profile=port evidence=$root canonical_repo=/fixture/omo
      migration_backup=1
      stop_options=(--drain-seconds=600)
      ((migration_backup)) && stop_options+=(--migration-backup)
      fail() { printf 'FAIL %s\\n' "$*"; exit 1; }
      registered_pid() { printf '%s\\n' "$service_pid"; }
      lab() { printf 'lab %s\\n' "$*" >>"$root/calls"; }
      systemd-run() { printf '%s\\n' "$@" >"$root/submitted"; }
      ${submit}
    `,
      root,
      String(process.pid),
    )
    expect(result.code).toBe(0)
    // The launching tool call ends here; the drain and stop run later in the worker, outside its step.
    expect(await Bun.file(join(root, "calls")).exists()).toBe(false)
    const submitted = (await readFile(join(root, "submitted"), "utf8")).split("\n")
    expect(submitted).toContain("--drain-seconds=600")
    expect(submitted).toContain("--migration-backup")
    // systemd reads properties only before the command.
    expect(submitted.slice(0, submitted.indexOf("/usr/bin/bash"))).toContain("--property=CPUWeight=1000")
    expect(submitted.slice(submitted.indexOf("--detached-worker"))).toEqual([
      "--detached-worker",
      root,
      "port",
      String(process.pid),
      "",
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("the main stop changes nothing when a running service cannot drain", async () => {
  if (!stopService || !mainStop) throw new Error("Installer main stop missing")
  const root = await mkdtemp(join(tmpdir(), "install-v2-stop-"))
  try {
    const result = await runShell(
      `
      root=$1
      service_pid=$2
      activation=0 profile=port drain_seconds=600 unprotected=0 evidence=$root
      fail() { printf '%s\\nactivation=%s\\n' "$*" "$activation"; exit 1; }
      registered_pid() { printf '%s\\n' "$service_pid"; }
      lab() {
        printf 'lab %s\\n' "$*" >>"$root/calls"
        [[ $* != *--drain* ]] || { printf 'Model steps were still in flight\\n'; return 1; }
      }
      ${stopService}
      ${mainStop}
      printf 'continued\\n'
    `,
      root,
      String(process.pid),
    )
    expect(result.code).toBe(1)
    expect(result.stdout).toContain("Model steps were still in flight")
    expect(result.stdout).toContain("was not stopped and nothing was changed")
    expect(result.stdout).toContain("activation=0")
    expect(result.stdout).not.toContain("continued")
    expect((await readFile(join(root, "calls"), "utf8")).trim().split("\n")).toEqual([
      "lab service stop --handoff --drain 600 --drain-report",
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const snapshotTool = installer.match(/^snapshot_tool\(\) \{\n[\s\S]*?^\}$/m)?.[0]

test("a replacement inherits the handoff its predecessor published, never a stale one", async () => {
  if (!snapshotTool) throw new Error("Installer snapshot_tool missing")
  const root = await mkdtemp(join(tmpdir(), "install-v2-handoff-"))
  try {
    const image = join(root, "image")
    // The fake service records the ticket it was started with, then stays alive for the environment comparison.
    await writeFile(
      image,
      '#!/usr/bin/python3 -I\nimport os, time\nopen(os.environ["HOME"] + "/ticket", "w").write(os.environ.get("OPENCODE_PTY_HANDOFF", "unset"))\ntime.sleep(5)\n',
      { mode: 0o755 },
    )
    const registration = join(root, "service-local.json")
    const ticket = { directory: "/run/daemon", instanceID: "instance", ticket: "ticket", expiresAt: Date.now() + 60_000 }
    const source = { id: "old", pid: 4194305, url: "http://127.0.0.1:1" }
    const start = async () => {
      // The captured environment carries the ticket the incumbent itself was started with.
      const result = await runShell(
        `${snapshotTool}
        printf 'HOME=%s\\0OPENCODE_PTY_HANDOFF=stale\\0' "$1" | snapshot_tool start "$2" "$3" >"$1/started"
        read -r pid kind <"$1/started"
        for _ in $(seq 50); do [[ -e $1/ticket ]] && break; sleep 0.1; done
        printf 'HOME=%s\\0' "$1" | snapshot_tool compare "$pid" >/dev/null && printf 'compare=same\\n'
        kill "$pid"
        printf '%s %s\\n' "$kind" "$(cat "$1/ticket")"
      `,
        root,
        image,
        registration,
      )
      await rm(join(root, "ticket"), { force: true })
      return result.stdout.trim().split("\n")
    }

    // given a current handoff published by the stopped service
    await writeFile(registration + ".pty-handoff", JSON.stringify({ source, handoff: ticket, expiresAt: ticket.expiresAt }))
    // then the replacement gets it, and the environment comparison ignores it
    expect(await start()).toEqual(["compare=same", "handoff " + JSON.stringify(ticket)])

    // given another service registered since the handoff was published
    await writeFile(registration, JSON.stringify({ ...source, id: "other" }))
    expect(await start()).toEqual(["compare=same", "fresh unset"])

    // given an expired handoff and no registration
    await rm(registration)
    await writeFile(registration + ".pty-handoff", JSON.stringify({ source, handoff: ticket, expiresAt: Date.now() - 1 }))
    expect(await start()).toEqual(["compare=same", "fresh unset"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
