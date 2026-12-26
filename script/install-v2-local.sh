#!/usr/bin/env bash
# Install the latest committed product snapshot; in-progress working files are not included.
set -Eeuo pipefail
umask 077

ws=/home/nikita/work/Projects/ai/op
repo=$ws/oh-my-openagent
canonical_repo=$repo
host=$ws/opencode
binary=$host/packages/cli/dist/cli-linux-x64/bin/opencode
launcher=/home/nikita/.local/bin/opencode-v2-lab
standard_launcher=/home/nikita/.local/bin/opencode
host_oid=17df794bb117de39656e80f8deda30185780109c
host_checkout_oid=17df794bb117de39656e80f8deda30185780109c
host_hash=36acafadc5003e968c87051ce82bef981b59bec60dfde39a4d7567c1a6acace8
old_host_hash=6c798554aa028081361e3b0adc612cf0cd62ccfed9596b641b46d9c53ab99013
host_candidate=$ws/.tmp/v2-host-local-17df794bb1/cli-linux-x64/bin/opencode
paths=(dist packages/lsp-tools-mcp/dist packages/lsp-daemon/dist packages/git-bash-mcp/dist packages/shared-skills/skills)

fail() {
	if [[ -n ${evidence:-} && -d $evidence ]]; then
		printf '%s\n' "$*" >>"$evidence/failure.log"
	fi
	printf '%s\n' "$*" >&2
	exit 1
}
g() { GIT_MASTER=1 GIT_OPTIONAL_LOCKS=0 command git "$@"; }
digest() { sha256sum "$1" | cut -d ' ' -f 1; }
# lab_cli, when set, names the CLI image that runs the command instead of the launcher's default.
lab_cli=
lab() {
	if [[ $profile == dev ]]; then
		env -u OPENCODE_V2_BIN ${lab_cli:+"OPENCODE_V2_BIN=$lab_cli"} HOME=/home/nikita "$launcher" dev "$@" 9>&-
	else
		env -u OPENCODE_V2_BIN -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME ${lab_cli:+"OPENCODE_V2_BIN=$lab_cli"} HOME=/home/nikita "$standard_launcher" "$@" 9>&-
	fi
}

host_flavor() {
	local executable=$1 root=$2 user_agent db
	mkdir -p "$root"
	user_agent=$(LC_ALL=C grep -aEo 'opencode/[a-zA-Z0-9._-]+/[0-9][a-zA-Z0-9.+-]*/cli' "$executable" | sort -u) || return 1
	[[ $user_agent =~ ^opencode/local/[^/]+/cli$ ]] || return 1
	db=$(env -i PATH=/usr/bin:/bin HOME="$root" XDG_CONFIG_HOME="$root/config" XDG_STATE_HOME="$root/state" XDG_DATA_HOME="$root/data" XDG_CACHE_HOME="$root/cache" TMPDIR="$root" "$executable" debug paths db) || return 1
	[[ $db == "$root/data/opencode/opencode-local.db" && ! -e $db ]] || return 1
	printf '%s\n' 'channel=local' 'default_port=49375' 'registration=service-local.json' 'database=opencode-local.db'
}

snapshot_tool() {
	/usr/bin/python3 -I -c '
import hashlib, hmac, json, os, re, secrets, subprocess, sys, time
from pathlib import Path

def parse(raw):
    if not raw or not raw.endswith(bytes(1)):
        raise ValueError()
    values = {}
    for entry in raw[:-1].split(bytes(1)):
        key, value = entry.split(b"=", 1)
        if not re.fullmatch(rb"[A-Za-z_][A-Za-z_0-9]*", key) or key in values:
            raise ValueError()
        values[key] = value
    return values

try:
    mode, *args = sys.argv[1:]
    old = parse(sys.stdin.buffer.read())
    # A PTY handoff ticket belongs to one start, not to the service environment.
    handoff_key = b"OPENCODE_PTY_HANDOFF"
    old.pop(handoff_key, None)
    if mode == "validate":
        profile, pid, expected = args
        if profile == "dev":
            base = os.fsencode("/home/nikita/.local/share/opencode-v2-lab/" + profile)
            for key, subdir in ((b"HOME", b"home"), (b"XDG_STATE_HOME", b"state"), (b"XDG_DATA_HOME", b"data"), (b"XDG_CONFIG_HOME", b"config")):
                if old.get(key) != base + b"/" + subdir:
                    raise ValueError()
        else:
            if old.get(b"HOME") != b"/home/nikita":
                raise ValueError()
            for key, path in ((b"XDG_STATE_HOME", b"/home/nikita/.local/state"), (b"XDG_DATA_HOME", b"/home/nikita/.local/share"), (b"XDG_CONFIG_HOME", b"/home/nikita/.config"), (b"XDG_CACHE_HOME", b"/home/nikita/.cache")):
                if key in old and old[key] != path:
                    raise ValueError()
            if any(b"opencode-v2-lab" in value for value in old.values()):
                raise ValueError()
        proc = Path("/proc") / pid
        argv = (proc / "cmdline").read_bytes().split(bytes(1))
        if argv[1:] != [b"serve", b"--service", b""]:
            raise ValueError()
        exe = (proc / "exe").resolve(strict=True)
        if profile == "dev":
            image = Path(os.fsdecode(old[b"OPENCODE_V2_BIN"]))
            runtime = Path(os.fsdecode(old[b"OPENCODE_V2_OMO"]))
            if image != exe or runtime != exe.parent / "omo" or not re.fullmatch(r"dev-activation\.[A-Za-z0-9]+", exe.parent.name) or exe.name != "host-opencode" or exe.parent.parent != Path("/home/nikita/work/Projects/adversa/.tmp/agent-models"):
                raise ValueError()
            if runtime.resolve(strict=True) != runtime:
                raise ValueError()
            print(runtime)
        elif exe != Path(expected):
            raise ValueError()
    elif mode == "compare":
        new = parse((Path("/proc") / args[0] / "environ").read_bytes())
        key = secrets.token_bytes(32)
        def digest(value):
            return hmac.digest(key, value, hashlib.sha256)
        equal = True
        for name in sorted((old.keys() | new.keys()) - {handoff_key}):
            same = name in old and name in new and hmac.compare_digest(digest(old[name]), digest(new[name]))
            print(name.decode("ascii"), "same" if same else "differs")
            equal &= same
        sys.exit(0 if equal else 1)
    elif mode == "start":
        image, registration = args
        # What the stopped service handed over (terminals and the shell commands of its daemon): the record its stop published
        # for the next service, while it is current and no other service registered since. Anything else starts fresh.
        try:
            record = json.loads(Path(registration + ".pty-handoff").read_bytes())
            current = json.loads(Path(registration).read_bytes()) if Path(registration).exists() else None
            if record["handoff"] is not None and record["expiresAt"] > time.time() * 1000 and (
                current is None or all(current.get(key) == record["source"].get(key) for key in ("id", "pid", "url"))
            ):
                old[handoff_key] = json.dumps(record["handoff"], separators=(",", ":")).encode()
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            pass
        process = subprocess.Popen([image, "serve", "--service"], env=old, cwd=old[b"HOME"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print(process.pid, "handoff" if handoff_key in old else "fresh")
    elif mode == "launcher":
        cli, *argv = args
        old[b"HOME"] = b"/home/nikita"
        if cli:
            old[b"OPENCODE_V2_BIN"] = os.fsencode(cli)
        os.execve(argv[0], argv, old)
    else:
        raise ValueError()
except (OSError, ValueError, KeyError):
    sys.exit("Activation environment or service identity validation failed.")
' "$@" 9>&-
}

# The service stops only at a safe boundary: it first lets the model steps in flight finish (`service stop --drain`).
drain_seconds=600
unprotected=0
migration_backup=0
while [[ ${1:-} == --drain-seconds=* || ${1:-} == --unprotected-restart || ${1:-} == --migration-backup ]]; do
	case $1 in
	--drain-seconds=*)
		drain_seconds=${1#*=}
		[[ $drain_seconds =~ ^[1-9][0-9]*$ ]] || fail '--drain-seconds= takes a positive number of seconds.' ;;
	--unprotected-restart) unprotected=1 ;;
	--migration-backup) migration_backup=1 ;;
	esac
	shift
done
stop_options=(--drain-seconds="$drain_seconds")
((unprotected)) && stop_options+=(--unprotected-restart)
((migration_backup)) && stop_options+=(--migration-backup)
operation=${1:-install}
profile=port
case $operation in
--activate-built-detached|--detached-worker)
	profile=${3:-port}
	[[ $profile == port || $profile == dev ]] || fail 'Activation profile must be port or dev.' ;;
esac
if ((migration_backup)) && [[ $profile != port || ( $operation != --activate-built-detached && $operation != --detached-worker ) ]]; then
	fail "--migration-backup requires standard detached activation."
fi
if (( migration_backup && unprotected )); then
	fail "--migration-backup cannot be combined with --unprotected-restart."
fi
if [[ $operation == --detached-worker ]]; then
	[[ $(</proc/self/cgroup) == */opencode-v2-activate-"$profile"-"${4:-}".service ]] || fail 'Detached worker is outside its activation unit.'
	export PATH=/home/nikita/.local/bin:/home/nikita/.nvm/versions/node/v24.16.0/bin:/usr/bin:/bin
fi
lab_root=/home/nikita/.local/share/opencode-v2-lab/$profile
registration=$lab_root/state/opencode/service-local.json
[[ $profile == dev ]] || registration=/home/nikita/.local/state/opencode/service-local.json
activation_url=http://127.0.0.1:49375
[[ $profile == port ]] || activation_url=http://127.0.0.1:49581
registered_pid() {
	jq -er --arg url "$activation_url" 'select(.url == $url) | .pid | select(type == "number" and . > 0 and floor == .)' "$registration"
}
with_snapshot() { printf '%s\0' "${service_env[@]}" | snapshot_tool "$@"; }
# Whether this shell descends from the registered service, as a command an OpenCode session runs does.
runs_under_service() {
	local pid=$$ service stat
	service=$(registered_pid 2>/dev/null) || return 1
	while ((pid > 1)); do
		((pid == service)) && return 0
		stat=$(<"/proc/$pid/stat") || return 1
		stat=${stat##*) }
		stat=${stat#* }
		pid=${stat%% *}
	done
	return 1
}

case $operation in
install) [[ $# == 0 ]] || fail 'Default installation takes no arguments.' ;;
--build-only) [[ $# == 1 ]] || fail '--build-only takes no additional arguments.' ;;
--activate-built-detached) [[ $# == 2 || ( $# == 3 && $3 == dev ) ]] || fail '--activate-built-detached requires a build evidence directory and optional dev profile.' ;;
--detached-worker) [[ $# == 4 && $4 =~ ^[1-9][0-9]*$ && ${INVOCATION_ID:-} =~ ^[a-f0-9]{32}$ ]] || fail 'Detached worker requires a transient user unit.' ;;
--activate-built) [[ $# == 2 ]] || fail '--activate-built requires a build evidence directory.' ;;
*) fail 'Usage: script/install-v2-local.sh [--drain-seconds=N] [--unprotected-restart] [--migration-backup] [--build-only | --activate-built EVIDENCE | --activate-built-detached EVIDENCE [dev]]' ;;
esac
# Stopping the service from inside it would hold every session on this caller's own tool call until the limit, and an
# unprotected stop would end this installer with the service. Only the detached worker stops it from outside.
if [[ $operation == install || $operation == --activate-built ]] && runs_under_service; then
	fail "This shell runs inside the $profile service, which this mode stops. From an OpenCode session run script/install-v2-local.sh --build-only, then script/install-v2-local.sh --activate-built-detached EVIDENCE."
fi
[[ $(realpath -- "$0") == "$repo/script/install-v2-local.sh" ]] || fail 'Use the canonical dev helper.'
[[ $(g -C "$repo" branch --show-current) == local/v2-stack ]] || fail 'Active branch local/v2-stack required.'
omo_oid=$(g -C "$repo" rev-parse HEAD)
[[ $profile == dev ]] || g -C "$repo" show "$omo_oid:script/install-v2-local.sh" | cmp -s - "$0" || fail 'Commit this helper before use.'

installed_host_hash=$(digest "$binary")
case $installed_host_hash in
"$old_host_hash") ;;
"$host_hash") host_candidate=$binary ;;
*) fail 'Installed host differs from the verified baseline.' ;;
esac
identity() {
	[[ $(g -C "$canonical_repo" rev-parse HEAD) == "$omo_oid" ]] || fail 'OMO HEAD changed; build the latest commit again.'
	[[ $(g -C "$host" rev-parse HEAD) == "$host_checkout_oid" ]] || fail 'Host checkout changed; verify its source against the host build.'
	[[ $(digest "$binary") == "$installed_host_hash" ]] || fail 'Installed host differs from the verified baseline.'
}
identity
[[ -x $host_candidate && $(digest "$host_candidate") == "$host_hash" ]] || fail 'Verified staged host missing or changed.'
if ! (cd "$repo" && grep -v '  packages/shared-skills/skills/' dist/v2-artifacts.sha256 | sha256sum --status --check); then
	# Pin the observed index.js bytes for rollback only; they are not a certified source build.
	(cd "$repo" && grep -v '  packages/shared-skills/skills/' dist/v2-artifacts.sha256 |
		sed -E 's/^[0-9a-f]{64}(  dist\/index\.js)$/f1af5038857942cf82827b506d3107c956436ebd6986ad590dc51b0ea61e1e04\1/' |
		sha256sum --status --check) || fail 'Installed prebuilt asset manifest mismatch.'
fi
if [[ $profile == dev ]]; then
	grep -Fxq "  port|dev) omo=\$ws/oh-my-openagent ;;" "$launcher" ||
		fail 'Apply the canonical port/dev launcher mapping before installation.'
else
	standard_config=/home/nikita/.config/opencode/opencode.json
	[[ -f $standard_config ]] || standard_config=/home/nikita/.config/opencode/opencode.jsonc
	bun --cwd "$canonical_repo" -e '
import { parse } from "jsonc-parser"
const errors = []
const config = parse(await Bun.file(process.argv[1]).text(), errors, { allowTrailingComma: true })
if (errors.length || !Array.isArray(config?.plugin) || !config.plugin.some((plugin) =>
    (Array.isArray(plugin) ? plugin[0] : plugin) === "file://" + process.argv[2])) process.exit(1)
' "$standard_config" "$repo" >/dev/null || fail 'Standard V2 configuration does not load the canonical OMO plugin.'
fi
for tool in bun node git tar cp bwrap jq flock; do
	command -v "$tool" >/dev/null || fail "Missing existing tool: $tool"
done
bun_bin=/home/nikita/.local/lib/node_modules/bun/bin/bun.exe
node_bin=/home/nikita/.nvm/versions/node/v24.16.0/bin/node
for file in "$bun_bin" "$node_bin"; do
	[[ -x $file ]] || fail "Missing executable: $file"
done
for asset in packages/lsp-tools-mcp/dist/cli.js packages/lsp-daemon/dist/cli.js packages/git-bash-mcp/dist/cli.js; do
	[[ -s $repo/$asset ]] || fail "Missing existing prebuilt asset: $asset"
done
[[ -d $repo/packages/shared-skills/skills && -d $repo/node_modules ]] || fail 'Missing existing skills or dependencies.'
for file in /etc/ld.so.cache /etc/ssl/certs/ca-certificates.crt /etc/hosts /etc/nsswitch.conf /etc/resolv.conf; do
	[[ -f $file && -r $file ]] || fail "Missing runtime input: $file"
done

stamp=$(date -u +%Y%m%dT%H%M%S.%NZ)
exec 9>"$repo/.omo/v2-install.lock"
if [[ $operation == --detached-worker ]]; then
	flock -w 5 9 || fail 'Another canonical V2 installation is active.'
else
	flock -n 9 || fail 'Another canonical V2 installation is active.'
fi
if [[ $operation == install || $operation == --build-only ]]; then
	evidence=$repo/.omo/evidence/v2-install-$stamp
	mkdir -p "$evidence/candidate" "$evidence/previous" "$evidence/failed"
	[[ -d $ws/.tmp ]] || fail 'Workspace .tmp directory required.'
	work=$(mktemp -d "$ws/.tmp/omo-v2-build.XXXXXXXX")
	copy=$work/source
	mkdir "$copy" "$work/home" "$work/tmp"
	host_flavor "$binary" "$work/probe-installed" >"$evidence/host-flavor-installed.log" || fail 'Installed host is not the expected local flavor.'
	host_flavor "$host_candidate" "$work/probe-candidate" >"$evidence/host-flavor-candidate.log" || fail 'Staged host is not the expected local flavor.'
	cmp -s "$evidence/host-flavor-installed.log" "$evidence/host-flavor-candidate.log" || fail 'Staged and installed host flavors differ.'
	# Archive committed bytes, never the dirty port tree or generated Senpi working files.
	g -C "$repo" archive "$omo_oid" | tar -xf - -C "$copy"
	# A main checkout has a .git directory: the sandbox mounts the overlay of that directory on this mount point.
	if [[ -d $repo/.git ]]; then
		mkdir "$copy/.git"
	else
		cp -p "$repo/.git" "$copy/.git"
	fi
	for deps in "$repo/node_modules" "$repo"/packages/*/node_modules "$repo/packages/omo-codex/plugin/node_modules"; do
		[[ -d $deps ]] || continue
		relative=${deps#"$repo/"}
		mkdir -p "$copy/$(dirname "$relative")"
		cp -a --reflink=auto "$deps" "$copy/$relative"
	done
	# OMO_PREBUILT_ROOT names a checkout that holds freshly built vendored MCP packages; the default reuses the installed ones.
	prebuilt=${OMO_PREBUILT_ROOT:-$repo}
	for asset in packages/lsp-tools-mcp/dist packages/lsp-daemon/dist packages/git-bash-mcp/dist; do
		[[ -s $prebuilt/$asset/cli.js ]] || fail "Missing prebuilt asset in $prebuilt: $asset"
		mkdir -p "$copy/$asset"
		cp -a --reflink=auto "$prebuilt/$asset/." "$copy/$asset/"
	done
	common=$(g -C "$repo" rev-parse --path-format=absolute --git-common-dir)
	printf 'omo_commit=%s\nhost_commit=%s\nhost_sha256=%s\nbuild_copy=%s\n' \
		"$omo_oid" "$host_oid" "$host_hash" "$copy" >"$evidence/provenance"

	# The source bind is a real directory: materialization must rename entire directories.
	TMPDIR="$work/tmp" bwrap --unshare-all --die-with-parent --tmpfs / --ro-bind /usr /usr \
		--symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
		--dir /etc/ssl/certs --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
		--ro-bind /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt \
		--ro-bind /etc/hosts /etc/hosts --ro-bind /etc/nsswitch.conf /etc/nsswitch.conf \
		--ro-bind /etc/resolv.conf /etc/resolv.conf \
		--dir /tools --ro-bind "$bun_bin" /tools/bun --ro-bind "$node_bin" /tools/node \
		--dev /dev --proc /proc \
		--bind "$work" "$work" \
		--bind "$copy" "$repo" --overlay-src "$common" --tmp-overlay "$common" \
		--clearenv \
		--setenv PATH "/tools:$repo/node_modules/.bin:/usr/bin:/bin" \
		--setenv SSL_CERT_FILE /etc/ssl/certs/ca-certificates.crt \
		--setenv HOME "$work/home" --setenv TMPDIR "$work/tmp" \
		--setenv XDG_CONFIG_HOME "$work/home/config" --setenv XDG_DATA_HOME "$work/home/data" \
		--setenv XDG_CACHE_HOME "$work/home/cache" --setenv XDG_STATE_HOME "$work/home/state" \
		--setenv CI true --setenv GIT_MASTER 1 --setenv GIT_TERMINAL_PROMPT 0 \
		--setenv OMO_SKIP_MATERIALIZE 1 \
		--setenv GIT_CONFIG_NOSYSTEM 1 --setenv GIT_CONFIG_GLOBAL /dev/null \
		--setenv GIT_CONFIG_COUNT 1 --setenv GIT_CONFIG_KEY_0 safe.directory --setenv GIT_CONFIG_VALUE_0 '*' \
		--chdir "$repo" bash -Eeuo pipefail -c '
		git read-tree "$1"
		bun build packages/omo-opencode/src/index.ts --outdir dist --target bun --format esm --external zod
		bun build packages/omo-opencode/src/tui.ts --outdir dist --target bun --format esm --external @opentui/core --external @opentui/keymap --external @opentui/solid --external solid-js
		bun run build:shared-skills-assets
		bun run build:node-require-shim
		tsc --emitDeclarationOnly
		bun build packages/omo-opencode/src/cli/index.ts --outdir dist/cli --target bun --format esm
		bun run build:cli-node
		bun run build:schema
		bun run build:omo-schema
	' bash "$omo_oid" \
		2>&1 | tee "$evidence/build.log"

	for path in "${paths[@]}"; do
		[[ -d $copy/$path && -d $repo/$path && ! -L $repo/$path ]] || fail "Missing or linked runtime directory: $path"
		mkdir -p "$evidence/candidate/$(dirname "$path")" "$evidence/previous/$(dirname "$path")" "$evidence/failed/$(dirname "$path")"
		cp -a --reflink=auto "$copy/$path" "$evidence/candidate/$path"
	done
	[[ -s $evidence/candidate/dist/index.js && -s $evidence/candidate/dist/tui.js ]] || fail 'Missing plugin entrypoints.'
	(
		cd "$evidence/candidate"
		find "${paths[@]}" -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
	) >"$evidence/artifacts.sha256"
	(
		cd "$evidence/candidate"
		tar -czf "$evidence/artifacts.tar.gz" "${paths[@]}"
	)
	printf 'archive_sha256=%s\n' "$(digest "$evidence/artifacts.tar.gz")" >>"$evidence/provenance"
	cp -p "$evidence/provenance" "$evidence/candidate/dist/v2-provenance"
	cp -p "$evidence/artifacts.sha256" "$evidence/candidate/dist/v2-artifacts.sha256"
	identity
	cp -p "$binary" "$evidence/previous/host-opencode"
	cp -p "$host_candidate" "$evidence/candidate/host-opencode"
	[[ $(digest "$evidence/previous/host-opencode") == "$installed_host_hash" && $(digest "$evidence/candidate/host-opencode") == "$host_hash" ]] || fail 'Host backup or candidate hash mismatch.'
else
	evidence=$(realpath -e -- "$2") || fail 'Build evidence directory is missing.'
	[[ $evidence == "$repo/.omo/evidence/v2-install-"* ]] || fail 'Use a canonical V2 build receipt.'
	for binding in "omo_commit=$omo_oid" "host_commit=$host_oid" "host_sha256=$host_hash"; do
		grep -Fxq "$binding" "$evidence/provenance" || fail 'Build receipt does not match current committed source and host.'
	done
	copy=
	while IFS='=' read -r key value; do
		[[ $key != build_copy ]] || copy=$value
	done <"$evidence/provenance"
	[[ -n $copy ]] || fail 'Build receipt has no source identity.'
	for path in "${paths[@]}"; do
		[[ -d $evidence/candidate/$path && ! -L $evidence/candidate/$path ]] || fail 'Built runtime candidate is missing or linked.'
	done
	(cd "$evidence/candidate" && sha256sum --status --check "$evidence/artifacts.sha256") || fail 'Built runtime candidate changed.'
	[[ $(digest "$evidence/previous/host-opencode") == "$installed_host_hash" && $(digest "$evidence/candidate/host-opencode") == "$host_hash" ]] || fail 'Build receipt host baseline or candidate changed.'
fi
if [[ $operation == --build-only ]]; then
	printf 'Built OMO %s; candidate and receipt: %s; smoke source: %s\n' "$omo_oid" "$evidence" "$copy"
	exit 0
fi
if [[ $operation == --activate-built-detached ]]; then
	old_pid=$(registered_pid) || fail "No running $profile service registration."
	kill -0 "$old_pid" || fail "The registered $profile service is not running."
	unit=opencode-v2-activate-$profile-$old_pid.service
	log=$(mktemp "$evidence/activation-$profile.XXXXXXXX.log")
	systemd-run --user --quiet --unit="$unit" --service-type=exec \
		--property=ExitType=cgroup --property=SuccessExitStatus=1 --property=CPUWeight=1000 --expand-environment=no \
		--property="StandardOutput=append:$log" --property=StandardError=inherit \
		/usr/bin/bash -c '"$@"; result=$?; printf "Activation exit: %s\n" "$result"; ((result == 0))' bash \
		"$canonical_repo/script/install-v2-local.sh" "${stop_options[@]}" --detached-worker "$evidence" "$profile" "$old_pid" 9>&- || fail 'Cannot submit detached activation.'
	printf 'Unit: %s\nLog: %s\n' "$unit" "$log"
	exit 0
fi

if [[ $operation == --detached-worker ]]; then
	[[ $(registered_pid) == "$4" ]] || fail 'The service changed after activation submission.'
	mapfile -d '' -t service_env <"/proc/$4/environ" || fail 'Cannot read the running service environment.'
	runtime=$(with_snapshot validate "$profile" "$4" "$binary") || fail 'Cannot preserve the running service environment.'
	[[ $(registered_pid) == "$4" ]] || fail 'The service changed during environment capture.'
	if [[ $profile == dev ]]; then
		source_evidence=$evidence
		repo=$runtime
		binary=$(dirname "$runtime")/host-opencode
		installed_host_hash=$(digest "$binary")
		evidence=$source_evidence/dev-$stamp
		mkdir -p "$evidence/previous" "$evidence/failed"
		cp -a --reflink=auto "$source_evidence/candidate" "$evidence/candidate"
		cp -p "$source_evidence/"{provenance,artifacts.sha256} "$evidence/"
		cp -p "$binary" "$evidence/previous/host-opencode"
		for path in "${paths[@]}"; do
			[[ -d $repo/$path && ! -L $repo/$path && $(realpath -e "$repo/$path") == "$repo/$path" ]] || fail 'Dev artifacts must be isolated.'
			mkdir -p "$evidence/previous/$(dirname "$path")" "$evidence/failed/$(dirname "$path")"
		done
		jq -e --arg plugin "file://$repo" 'any(.plugin[]; . == $plugin or (type == "array" and .[0] == $plugin))' "$lab_root/config/opencode/opencode.json" >/dev/null || fail 'Dev is not configured to load its isolated OMO copy.'
	fi
	if [[ $profile == dev ]]; then
		lab() { with_snapshot launcher "$lab_cli" "$launcher" "$profile" "$@"; }
	else
		lab() { with_snapshot launcher "$lab_cli" "$standard_launcher" "$@"; }
	fi
fi

# Stops the registered service and hands its running work to the next one: the process daemon keeps its shell commands
# and terminals, and full Code Mode scripts are saved for the next server, which also continues each interrupted turn.
# Only a model response in flight cannot move, so the drain waits for those alone; the caller may accept cutting them
# with --unprotected-restart, and otherwise a server that cannot drain keeps running. The verified candidate's CLI runs
# the stop because the incumbent's may predate --handoff. Without a running service there is nothing to stop, and a stop
# would discard the handoff a previous stop published.
stop_service() {
	local pid lab_cli=$evidence/candidate/host-opencode
	pid=$(registered_pid 2>/dev/null) && kill -0 "$pid" 2>/dev/null || return 0
	if ((unprotected)); then
		lab service stop --handoff
		return
	fi
	lab service stop --handoff --drain "$drain_seconds" --drain-report
}

# Clones the stopped application state. Only reflinks and the blob comparison run here, while the service is down; the
# slower SQLite validation of the private clone waits until the replacement serves (verify_migration_backup), so the
# outage and the PTY handoff ticket's lifetime do not include it.
create_migration_backup() {
	local db=$migration_data/opencode-local.db blobs=$migration_data/blobs special
	migration_tmp="$evidence/previous/.application-state.$stamp.tmp"
	mkdir -m 0700 "$migration_tmp" || fail "Cannot create migration backup directory."
	[[ ! -L $db && ! -L $db-wal && ! -e $db-journal && ! -L $db-journal ]] || fail 'Unexpected SQLite paths or rollback journal.'
	if [[ -e "$db" ]]; then
		[[ -f $db ]] || fail 'SQLite database is not a regular file.'
		cp --reflink=always -- "$db" "$migration_tmp/opencode-local.db" || fail 'SQLite reflink failed.'
		if [[ -e $db-wal ]]; then
			[[ -f $db-wal ]] || fail 'SQLite WAL is not a regular file.'
			cp --reflink=always -- "$db-wal" "$migration_tmp/opencode-local.db-wal" || fail 'SQLite WAL reflink failed.'
		fi
		chmod 0600 "$migration_tmp/opencode-local.db"
	else
		[[ ! -e $db-wal ]] || fail 'SQLite WAL exists without its database.'
		: >"$migration_tmp/database.absent"; chmod 0600 "$migration_tmp/database.absent"
	fi
	[[ ! -L $blobs && ( ! -e $blobs || -d $blobs ) ]] || fail 'Blob root is not a real directory.'
	if [[ -d "$blobs" ]]; then
		special=$(find "$blobs" -mindepth 1 ! -type d ! -type f -print -quit) || fail 'Cannot inspect blob directory.'
		[[ -z $special ]] || fail 'Blob directory contains a linked or special file.'
		mkdir -m 0700 "$migration_tmp/blobs"; cp -a --reflink=always "$blobs/." "$migration_tmp/blobs/" || fail "Blob backup failed."
		( cd "$blobs" && find . -type f -printf "%P\0" | sort -z | xargs -0 -r sha256sum ) >"$migration_tmp/source-blobs.sha256"
		( cd "$migration_tmp/blobs" && find . -type f -printf "%P\0" | sort -z | xargs -0 -r sha256sum ) >"$migration_tmp/blobs.sha256"
		cmp -s "$migration_tmp/source-blobs.sha256" "$migration_tmp/blobs.sha256" || fail "Blob backup differs from source."
	else
		: >"$migration_tmp/blobs.absent"; chmod 0600 "$migration_tmp/blobs.absent"
	fi
}

# Validates the private clone and publishes it as the rollback pair. It reads only the clone.
verify_migration_backup() {
	local tmp=$migration_tmp root="$evidence/previous/application-state" blob_rows=0 blob_path blob_size checkpoint
	if [[ -e $tmp/opencode-local.db ]]; then
		# Checkpoint only the private clone. A stopped server can still leave committed frames in its WAL.
		checkpoint=$(sqlite3 -batch -bail "$tmp/opencode-local.db" 'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA quick_check;') || fail 'SQLite backup validation failed.'
		[[ $checkpoint == $'0|0|0\nok' || $checkpoint == $'0|-1|-1\nok' ]] || fail 'SQLite backup failed checkpoint or quick_check.'
		printf "database=present\n" >"$tmp/manifest"
	else
		printf "database=absent\n" >"$tmp/manifest"
	fi
	if [[ -d $tmp/blobs ]]; then
		if [[ -e $tmp/opencode-local.db ]]; then
			blob_rows=$(sqlite3 -readonly "$tmp/opencode-local.db" "SELECT count(*) FROM blob_v2;") || fail "Cannot inspect blob rows."
			if [[ $blob_rows =~ ^[1-9][0-9]*$ ]]; then
				sqlite3 -readonly -separator "|" "$tmp/opencode-local.db" "SELECT hash,bytes FROM blob_v2;" >"$tmp/referenced-blobs" || fail "Cannot enumerate referenced blobs."
				while IFS="|" read -r blob_path blob_size; do
					[[ $blob_path =~ ^[a-zA-Z0-9_-]+$ && $blob_size =~ ^[0-9]+$ ]] || fail 'Invalid blob catalog entry.'
					[[ -f "$tmp/blobs/$blob_path" ]] || fail "Referenced blob is missing."
					[[ $(stat -c %s "$tmp/blobs/$blob_path") == "$blob_size" ]] || fail "Referenced blob size mismatch."
				done <"$tmp/referenced-blobs"
			fi
		fi
		printf "blobs=present;rows=%s\n" "${blob_rows:-0}" >>"$tmp/manifest"
	else
		if [[ -e $tmp/opencode-local.db ]]; then
			blob_rows=$(sqlite3 -readonly "$tmp/opencode-local.db" "SELECT count(*) FROM blob_v2;") || fail "Cannot inspect blob rows."
			[[ $blob_rows == 0 ]] || fail "Blob rows exist but blob directory is absent."
		fi
		printf "blobs=absent;rows=%s\n" "${blob_rows:-0}" >>"$tmp/manifest"
	fi
	chmod 0600 "$tmp/manifest"; mv -T "$tmp" "$root" || fail "Cannot publish migration backup."
}

# Both host builds bind before opening application state. Reserve that bind during the clone,
# including against a contender that was already exec'd before the executable fence closed.
reserve_migration_port() {
	local ready
	coproc migration_socket {
		exec /usr/bin/python3 -I -c '
import socket, sys
with socket.socket() as listener:
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", int(sys.argv[1])))
    listener.listen(1)
    print("held", flush=True)
    sys.stdin.buffer.read(1)
' "${activation_url##*:}" 9>&-
	}
	migration_socket_pid=${migration_socket_PID:-}
	migration_socket_input=${migration_socket[1]:-}
	[[ -n $migration_socket_input ]] && read -r -t 5 ready <&"${migration_socket[0]}" && [[ $ready == held ]]
}

release_migration_port() {
	[[ -n $migration_socket_input ]] || return 0
	exec {migration_socket_input}>&-
	migration_socket_input=
	wait "$migration_socket_pid"
}

no_contender() {
	/usr/bin/python3 -I -c '
import os, sys
from pathlib import Path

image = os.stat(sys.argv[1])
for proc in Path("/proc").iterdir():
    if not proc.name.isdecimal():
        continue
    try:
        if not os.path.samestat(image, (proc / "exe").stat()):
            continue
        if (proc / "cmdline").read_bytes().split(bytes(1))[1:3] == [b"serve", b"--service"]:
            sys.exit(1)
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        continue
' "$binary"
}

# The executable fence stops new contenders. One that a window started before the fence closed can still take the free
# port: it waits up to 15 seconds for it. Let such contenders exit, and hand over from one that already serves.
clear_contenders() {
	local attempt
	for ((attempt = 0; attempt < 200; attempt++)); do
		no_contender && return
		stop_service || return
		sleep 0.1
	done
	return 1
}

# Runs only after stop_service, so it starts a stopped service and has nothing to drain. Both paths pass on the handoff
# the stop published; `service restart` would run a stop first, which discards it.
restart_service() {
	if [[ $operation != --detached-worker ]]; then
		lab_cli=$1 lab service start
		return
	fi
	local started child current attempt
	started=$(with_snapshot start "$1" "$registration") || return 1
	child=${started%% *}
	printf 'Replacement PID %s started (%s)\n' "$child" "${started#* }"
	replacement_pid=$child
	for ((attempt = 0; attempt < 200; attempt++)); do
		current=$(registered_pid 2>/dev/null) || current=
		if [[ $current == "$child" ]]; then
			with_snapshot compare "$child"
			return
		fi
		kill -0 "$child" 2>/dev/null || break
		sleep 0.1
	done
	# A migration child might already have opened application state. The failure handler
	# drains only its verified registration and does not send it an unprotected signal.
	if (( ! ${migration_backup:-0} )); then kill "$child" 2>/dev/null || true; fi
	printf '%s\n' 'Replacement service did not register under its new PID.' >&2
	return 1
}

lab_config=$lab_root/config/opencode
if [[ $profile == dev ]]; then
	[[ -e $lab_root/.credentials-imported ]] || fail 'Credential-import marker missing; refusing to modify credentials.'
else
	lab_config=/home/nikita/.config/opencode
fi
config_file=$lab_config/opencode.json
[[ $profile == dev ]] || config_file=$standard_config
config_before=$(sha256sum "$config_file" "$lab_config/cli.json")
printf '\n- Install checkpoint: OMO commit `%s`, host commit `%s`, host SHA-256 `%s`; staged and rollback artifacts `%s`; build copy `%s`. Activation will replace both artifacts and restart the selected profile once.\n' \
	"$omo_oid" "$host_oid" "$host_hash" "$evidence" "$copy" >"$evidence/activation-checkpoint.md"

activation=0
started_replacement=0
fenced=0
staged_host=
rollback_host=
migration_socket_input=
migration_tmp=
replacement_pid=
moved=()
rollback() {
	result=$?
	trap - EXIT INT TERM
	if (( activation && ${migration_backup:-0} && started_replacement )); then
		if [[ -n $replacement_pid && $(registered_pid 2>/dev/null) == "$replacement_pid" ]]; then
			lab service stop --drain "$drain_seconds" >>"$evidence/rollback.log" 2>&1 ||
				printf 'Could not drain the migration candidate; do not stop it without a drain.\n' >&2
		fi
		pair=$evidence/previous/application-state
		[[ -d $pair ]] || pair="${migration_tmp:-$pair} (clone not validated)"
		printf 'Migration may have run; do not enable the old host or restore data without reviewing writes. Pair: %s; candidate: %s\n' "$pair" "$staged_host" | tee -a "$evidence/failure.log" >&2
		exit "$result"
	fi
	if ((activation)); then
		set +e
		printf 'Restoring previous %s artifacts and service.\n' "$profile"
		# The replacement failed verification, so the old build comes back even when its steps cannot finish in time.
		if (( ! ${migration_backup:-0} )) && ! stop_service >>"$evidence/rollback.log" 2>&1; then
			printf 'The replacement %s service was not drained; stopping it without a drain.\n' "$profile" >>"$evidence/rollback.log"
			lab_cli=$evidence/candidate/host-opencode lab service stop --handoff >>"$evidence/rollback.log" 2>&1
		fi
		restored=1
		for ((i = ${#moved[@]} - 1; i >= 0; i--)); do
			path=${moved[i]}
			[[ -d $evidence/previous/$path ]] || continue
			if [[ -e $repo/$path ]]; then
				mv -T "$repo/$path" "$evidence/failed/$path" || {
					restored=0
					continue
				}
			fi
			mv -T "$evidence/previous/$path" "$repo/$path" || restored=0
		done
		local current=
		if (( ${migration_backup:-0} )); then
			release_migration_port >>"$evidence/rollback.log" 2>&1
			current=$(registered_pid 2>/dev/null) || current=
		fi
		if [[ -n $current ]] && kill -0 "$current" 2>/dev/null; then
			# No candidate was started. Do not stop a contender that won the port on abort.
			chmod --reference="$rollback_host" "$binary"
			restored=0
		else
			# The fence stays closed until the old build is registered, so no window can take its place. Whatever the
			# result, the old executable then opens again: without a service, a window has to be able to start one.
			if ((restored)); then
				restart_service "$rollback_host" >>"$evidence/rollback.log" 2>&1 || restored=0
			fi
			mv -T "$rollback_host" "$binary" || restored=0
		fi
		rm -f -- "$staged_host"
		if [[ $operation == --detached-worker ]]; then cat "$evidence/rollback.log"; fi
		printf 'Activation failed; exit=%s; restored=%s. Backups and candidates: %s\n' "$result" "$restored" "$evidence" | tee -a "$evidence/failure.log" >&2
	elif ((fenced)); then
		# Drain failed before the incumbent exited. Reopen the same image; do not touch the service.
		chmod --reference="$rollback_host" "$binary" || printf 'Could not restore the old executable mode.\n' >&2
		rm -f -- "$staged_host" "$rollback_host"
	fi
	exit "$result"
}
trap rollback EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
staged_host=$binary.staged.$stamp
rollback_host=$binary.rollback.$stamp
[[ -f $binary && ! -L $binary && -x $binary ]] || fail 'Activation requires the canonical executable to be open for normal use.'
[[ ! -e $staged_host && ! -L $staged_host && ! -e $rollback_host && ! -L $rollback_host ]] || fail 'Host staging path already exists.'
if ((migration_backup)); then
	migration_data=/home/nikita/.local/share/opencode
	command -v sqlite3 >/dev/null || fail 'sqlite3 is required for migration backup.'
	[[ ! -e $evidence/previous/application-state && ! -L $evidence/previous/application-state ]] || fail 'Migration backup destination already exists.'
	for entry in "${service_env[@]}"; do
		case $entry in OPENCODE_DB=*|OPENCODE_DISABLE_CHANNEL_DB=1|OPENCODE_DISABLE_CHANNEL_DB=true) fail 'Migration requires the standard channel database.' ;; esac
	done
	if [[ -e $lab_config/service-local.json ]]; then
		jq -e '((.env // {}) | (has("OPENCODE_DB") or has("OPENCODE_DISABLE_CHANNEL_DB")) | not)' "$lab_config/service-local.json" >/dev/null ||
			fail 'Saved service configuration must use the standard channel database.'
	fi
	[[ $(registered_pid) == "$4" && $(digest "/proc/$4/exe") == "$installed_host_hash" ]] || fail 'Incumbent changed before the migration fence.'
	migration_cli=$rollback_host
	lab() { with_snapshot launcher "" "${lab_cli:-$migration_cli}" "$@"; }
else
	lab_cli=$staged_host
fi
cp -p --reflink=auto "$evidence/candidate/host-opencode" "$staged_host"
cp -p --reflink=auto "$evidence/previous/host-opencode" "$rollback_host"
# A window that loses the service starts one from the canonical image within milliseconds, with its own environment and
# control group. Without execute permission that start fails and the window retries every second, until it finds the
# replacement. The incumbent keeps its mapped image. Only the verified private paths run until activation completes.
fenced=1
chmod a-x "$binary"
printf 'Handing off and stopping %s service after its model responses in flight (up to %ss), then installing verified artifacts.\n' "$profile" "$drain_seconds"
old_pid=$(registered_pid 2>/dev/null) || old_pid=
if ! stop_service >"$evidence/stop.log" 2>&1; then
	if [[ -n $old_pid ]] && kill -0 "$old_pid" 2>/dev/null; then
		fail "$(cat "$evidence/stop.log")
The $profile service was not stopped and nothing was changed. If it predates drains, rerun with --unprotected-restart to cut its model responses in flight."
	fi
	activation=1
	fail "$(cat "$evidence/stop.log")
Stopping the $profile service failed after it exited; restarting it."
fi
activation=1
if ((migration_backup)); then
	if [[ $old_pid != "$4" ]] || kill -0 "$old_pid" 2>/dev/null; then
		fail 'The verified incumbent has not stopped.'
	fi
	reserve_migration_port || fail 'Cannot reserve the service port; another contender may already own it.'
	create_migration_backup
else
	clear_contenders >>"$evidence/stop.log" 2>&1 || fail 'A service that a window started did not stop; retry activation.'
fi
identity
[[ $(sha256sum "$config_file" "$lab_config/cli.json") == "$config_before" ]] || fail 'Activation changed lab configuration.'
for path in "${paths[@]}"; do
	moved+=("$path")
	mv -T "$repo/$path" "$evidence/previous/$path"
	mv -T "$evidence/candidate/$path" "$repo/$path"
done

printf 'Starting replacement service; evidence: %s\n' "$evidence"
if ((migration_backup)); then
	no_contender || fail 'An already-executed incumbent contender is still waiting to bind; retry activation.'
	release_migration_port || fail 'Lost the managed-service reservation during backup.'
	migration_cli=$staged_host
fi
started_replacement=1
if ((migration_backup)); then
	if ! restart_service "$staged_host" >"$evidence/restart.log" 2>&1; then
		cat "$evidence/restart.log"
		fail 'Migration candidate did not take ownership.'
	fi
	cat "$evidence/restart.log"
elif [[ $operation == --detached-worker ]]; then
	restart_service "$staged_host" 2>&1 | tee "$evidence/restart.log"
else
	restart_service "$staged_host" >"$evidence/restart.log" 2>&1
fi
running_matches() {
	pid=$(registered_pid) || return 1
	[[ $(digest "/proc/$pid/exe") == "$host_hash" ]]
}
running_matches || fail 'Running V2 executable does not match the installed host.'
if ((migration_backup)); then
	[[ $pid == "$replacement_pid" && $(readlink "/proc/$pid/exe") == "$staged_host" ]] || fail 'Migration candidate lost ownership.'
fi
identity
[[ $(sha256sum "$config_file" "$lab_config/cli.json") == "$config_before" ]] || fail 'Activation changed lab configuration.'
(
	cd "$repo"
	sha256sum --check "$evidence/artifacts.sha256"
) >"$evidence/installed-hashes.log"
printf 'running_pid=%s\nrunning_exe_sha256=%s\n' "$pid" "$host_hash" >>"$evidence/provenance"
# A matching server executable does not prove that the workspace plugin loaded.
password=$(lab service get password 2>/dev/null) || fail 'Unable to obtain the V2 service credential.'
printf '%s' "$password" | OMO_INSTALL_WORKSPACE="$ws" OMO_INSTALL_URL="$activation_url" OMO_INSTALL_PLUGIN="$repo" bun --cwd "$canonical_repo" -e '
try {
	const password = (await Bun.stdin.text()).trim()
	if (!password) throw new Error("credential unavailable")
	const signal = AbortSignal.timeout(300000)
	const { setTimeout } = await import("node:timers/promises")
	const { z } = await import("zod")
	const authorization = `Basic ${btoa(`opencode:${password}`)}`
	const url = new URL("/api/agent", process.env.OMO_INSTALL_URL)
	url.searchParams.set("location[directory]", process.env.OMO_INSTALL_WORKSPACE)
	const catalog = z.object({ data: z.array(z.object({ id: z.string().min(1) })) })
	const pluginUrl = new URL("/api/plugin", process.env.OMO_INSTALL_URL)
	pluginUrl.searchParams.set("location[directory]", process.env.OMO_INSTALL_WORKSPACE)
	const plugins = z.object({ data: z.array(z.object({ source: z.object({ type: z.string(), path: z.string().optional() }), state: z.object({ status: z.string() }) })) })
	const requiredPaths = [process.env.OMO_INSTALL_PLUGIN, "/op/opencode-with-claude", "/oc-codex-multi-auth"]
	// OMO omits Hephaestus when its configured model is not a supported GPT model, so its absence is not a load failure.
	const primary = [/sisyphus/i, /prometheus/i, /atlas/i]
	let last = "no response received"
	const expired = () => new Error("deadline expired; last observation: " + last)
	async function request(endpoint, schema) {
		let response
		try {
			response = await fetch(endpoint, { headers: { authorization }, signal, redirect: "error" })
		} catch (error) {
			if (signal.aborted) throw expired()
			if (error?.code !== "ECONNREFUSED") throw new Error(endpoint.pathname + ": request failed")
			last = endpoint.pathname + ": connection refused"
			return
		}
		if (response.status !== 200) {
			await response.body?.cancel()
			last = endpoint.pathname + ": HTTP " + response.status
			if ([408, 425, 429, 500, 502, 503, 504].includes(response.status)) return
			throw new Error(last)
		}
		try {
			return schema.parse(await response.json())
		} catch {
			if (signal.aborted) throw expired()
			throw new Error(endpoint.pathname + ": invalid response")
		}
	}
	for (;;) {
		if (signal.aborted) throw expired()
		const body = await request(url, catalog)
		const inventory = body && await request(pluginUrl, plugins)
		if (inventory) {
			const missing = [
				...primary.filter((name) => !body.data.some((agent) => name.test(agent.id))).map((name) => "agent " + name.source),
				...requiredPaths.filter((path) => !inventory.data.some((plugin) => plugin.state.status === "active" && plugin.source.type === "local" && plugin.source.path?.includes(path))).map((path) => "active plugin " + path),
			]
			if (!missing.length) break
			last = "missing " + missing.join(", ")
		}
		try { await setTimeout(100, undefined, { signal }) } catch {
			throw expired()
		}
	}
	console.log(`OMO activation check: HTTP 200; primary agents ${primary.length}; OMO/OWC/oc-codex plugins active`)
} catch (error) {
	console.error("OMO activation check failed: " + (error instanceof Error ? error.message : "unexpected error"))
	process.exit(1)
}
' 2>&1 | tee "$evidence/activation-check.log" || fail 'OMO plugin activation was not verified.'
unset password
[[ $(sha256sum "$config_file" "$lab_config/cli.json") == "$config_before" ]] || fail 'Activation changed lab configuration.'
if ((migration_backup)); then verify_migration_backup; fi
[[ $(registered_pid) == "$pid" ]] || fail 'The replacement lost ownership before publication.'
mv -T "$staged_host" "$binary"
activation=0
fenced=0
rm -f -- "$rollback_host"
printf 'Installed OMO %s using host %s; receipt and rollback: %s\n' "$omo_oid" "$host_oid" "$evidence"
