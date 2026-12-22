import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { appendFile, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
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
    await writeFile(join(root, "host.rollback"), "previous host")
    // Only the rollback runs: the replacement's drain fails, as when its HTTP hangs or resumed sessions stay busy.
    const child = Bun.spawn(
      [
        "/bin/bash",
        "-c",
        `
      root=$1
      service_pid=$2
      activation=1 profile=port operation=install drain_seconds=600 unprotected=0
      binary=$root/host rollback_host=$root/host.rollback staged_host=$root/host.staged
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
    expect(await readFile(join(root, "host"), "utf8")).toBe("previous host")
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
    timeout: 20_000,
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

const helpers = ["fail", "digest", "registered_pid", "with_snapshot"].map(
  (name) => installer.match(new RegExp(`^${name}\\(\\) \\{(?:.*\\}$|\\n[\\s\\S]*?^\\}$)`, "m"))?.[0],
)
const serviceFunctions = installer.match(/^stop_service\(\) \{\n[\s\S]*?(?=^lab_config=)/m)?.[0]
const activate = installer.match(/^activation=0\nstarted_replacement=0\n[\s\S]*/m)?.[0]

// A host image is a copy of bash, so "IMAGE serve --service" runs this file from the home directory: the mode bits, the
// process image and its command line are real. The directory "port" stands for the service port, which one process holds.
const fakeService = `
build=$(sha256sum "/proc/$$/exe" | cut -d ' ' -f 1)
[[ -e $HOME/crash && $build == "$(<"$HOME/crash")" ]] && exit 1
until mkdir "$HOME/port" 2>/dev/null; do
  [[ $STARTER != earlier ]] && pid=$(jq -er .pid "$HOME/service.json" 2>/dev/null) && kill -0 "$pid" 2>/dev/null && exit 0
  sleep 0.02
done
trap 'rm -f "$HOME/service.json"; rmdir "$HOME/port"; exit 0' TERM
jq -n --arg build "$build" --arg starter "$STARTER" --arg handoff "\${OPENCODE_PTY_HANDOFF:-}" --argjson pid $$ \
  '{id: "\\($pid)", url: "http://fixture", $pid, $build, $starter, $handoff}' >"$HOME/service.$$"
mv "$HOME/service.$$" "$HOME/service.json"
while :; do sleep 0.02; done
`

// An open window: it connects to the registered service, and starts one from the canonical image when there is none.
const fakeWindow = `
cd "$HOME"
while :; do
  if pid=$(jq -er .pid service.json 2>/dev/null) && kill -0 "$pid" 2>/dev/null; then
    printf '%s' "$pid" >connected.tmp && mv connected.tmp connected
  else
    STARTER=window "$1" serve --service &
    while kill -0 $! 2>/dev/null && [[ ! -e service.json ]]; do sleep 0.01; done
    : >attempted
  fi
  sleep 0.02
done
`

test.each([
  ["succeeds", 0, "new"],
  ["meets a service start from before the fence", 0, "new"],
  ["starts a replacement that crashes", 1, "old"],
  ["fails its verification", 1, "old"],
  ["is terminated during its verification", 143, "old"],
  ["cannot drain", 1, "old"],
] as const)(
  "an open window never takes the service from an activation that %s",
  async (scenario, code, expected) => {
    if (!snapshotTool || !rollback || !serviceFunctions || !activate || helpers.includes(undefined))
      throw new Error("Installer activation section missing")
    const root = await mkdtemp(join(tmpdir(), "install-v2-race-"))
    const running: Bun.Subprocess[] = []
    const registration = join(root, "service.json")
    const service = () => Bun.file(registration).json()
    const hash = async (path: string) =>
      new Bun.CryptoHasher("sha256").update(await Bun.file(path).bytes()).digest("hex")
    try {
      // given an incumbent of the old build, a verified candidate, and an open window
      const binary = join(root, "bin/opencode")
      const evidence = join(root, "evidence")
      for (const path of ["bin", "repo/dist", "evidence/candidate/dist", "evidence/previous", "evidence/failed"])
        await mkdir(join(root, path), { recursive: true })
      for (const path of ["bin/opencode", "evidence/previous/host-opencode", "evidence/candidate/host-opencode"])
        await copyFile("/usr/bin/bash", join(root, path))
      await appendFile(join(evidence, "candidate/host-opencode"), "new build")
      const hashes = { old: await hash(binary), new: await hash(join(evidence, "candidate/host-opencode")) }
      await writeFile(join(root, "repo/dist/index.js"), "old")
      await writeFile(join(evidence, "candidate/dist/index.js"), "new")
      await writeFile(join(root, "serve"), fakeService)
      await writeFile(join(root, "cli.json"), "{}")
      if (scenario === "starts a replacement that crashes") await writeFile(join(root, "crash"), hashes.new)
      const env = { HOME: root, PATH: "/usr/bin:/bin" }
      const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const
      running.push(
        Bun.spawn([binary, "serve", "--service"], { ...quiet, cwd: root, env: { ...env, STARTER: "installer" } }),
      )
      running.push(Bun.spawn(["/bin/bash", "-c", fakeWindow, "window", binary], { ...quiet, env }))
      const connected = `for _ in $(seq 500); do
        [[ -e $1/connected && $(<"$1/connected") == "$(jq .pid "$1/service.json" 2>/dev/null)" ]] && exit 0
        sleep 0.02
      done; exit 1`
      expect((await runShell(connected, root)).code).toBe(0)
      const incumbent = await service()
      // This start still waits for the port when the incumbent stops, as one from an unresponsive incumbent does.
      if (scenario === "meets a service start from before the fence")
        running.push(
          Bun.spawn([binary, "serve", "--service"], { ...quiet, cwd: root, env: { ...env, STARTER: "earlier" } }),
        )

      // when the shipped activation section runs
      const result = await runShell(
        `
        set -Eeuo pipefail
        root=$1 scenario=$2 host_hash=$3
        binary=$root/bin/opencode repo=$root/repo evidence=$root/evidence ws=$root canonical_repo=$root
        registration=$root/service.json activation_url=http://fixture
        operation=--detached-worker profile=port stamp=test paths=(dist)
        drain_seconds=600 unprotected=0 migration_backup=0 lab_cli= omo_oid=omo host_oid=host
        ${helpers.join("\n")}
        ${snapshotTool}
        installed_host_hash=$(digest "$binary")
        identity() { [[ $(digest "$binary") == "$installed_host_hash" ]] || fail 'Installed host changed.'; }
        lab_config=$root config_file=$root/cli.json
        config_before=$(sha256sum "$config_file" "$lab_config/cli.json")
        (cd "$evidence/candidate" && sha256sum dist/index.js) >"$evidence/artifacts.sha256"
        mapfile -d '' -t service_env <"/proc/$(registered_pid)/environ"
        # A command of the CLI image. A stop returns only after the window noticed it and tried to start a service.
        lab() {
          local pid
          [[ -x \${lab_cli:-$binary} ]] || return 126
          [[ $2 != get ]] || { printf 'credential'; return; }
          [[ $scenario != 'cannot drain' ]] || return 1
          pid=$(registered_pid) || return 0
          jq -c '{source: {id, pid, url}, handoff: {ticket: .id}, expiresAt: 9999999999999}' "$registration" >"$registration.pty-handoff"
          rm -f "$root/attempted"
          kill "$pid"
          for _ in $(seq 500); do [[ ! -e $root/attempted && ! -e $registration ]] || return 0; sleep 0.01; done
          return 1
        }
        bun() {
          cat >/dev/null
          case $scenario in
          'fails its verification') return 1 ;;
          'is terminated during its verification') kill -TERM $$ ;;
          esac
        }
        ${serviceFunctions}
        ${activate}
      `,
        root,
        scenario,
        hashes.new,
      )

      // then the service runs the expected build with the captured environment, and the window follows it
      expect(result.code).toBe(code)
      const current = await service()
      expect(current).toMatchObject({ build: hashes[expected], starter: "installer" })
      if (scenario === "cannot drain") expect(current.pid).toBe(incumbent.pid)
      else expect(JSON.parse(current.handoff)).toHaveProperty("ticket")
      if (scenario === "succeeds") expect(JSON.parse(current.handoff)).toEqual({ ticket: String(incumbent.pid) })
      expect((await runShell(connected, root)).code).toBe(0)
      // and the canonical executable is that build, opens again, and is the only one left
      expect(await hash(binary)).toBe(hashes[expected])
      expect((await stat(binary)).mode & 0o111).toBe(0o111)
      expect(await readdir(join(root, "bin"))).toEqual(["opencode"])
      expect(await readFile(join(root, "repo/dist/index.js"), "utf8")).toBe(expected)
    } finally {
      running[1]?.kill()
      await running[1]?.exited
      await runShell(
        `pid=$(jq -er .pid "$1/service.json") && kill "$pid" && while kill -0 "$pid"; do sleep 0.02; done`,
        root,
      )
      for (const child of running) child.kill("SIGKILL")
      await Promise.all(running.map((child) => child.exited))
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)
