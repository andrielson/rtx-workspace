import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { $ } from 'bun'

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveComposeProject } from './compose-project'

// The Tests stack's per-worktree identity, resolved from (or generated
// into) tests/.env — see compose-project.ts for the record's contract and
// the compose-file header for the full rationale (ADR 0010). The explicit
// flag below still outranks both that .env and any stray exported
// COMPOSE_PROJECT_NAME in a shell, so nothing can hijack the suite's
// identity.
const project = resolveComposeProject('tests/.env')
console.log(`Tests stack project: ${project}`)

// Every docker compose invocation in this suite goes through this prefix:
// the Tests compose file plus the shared project name. Bun Shell expands an
// interpolated array into separate arguments.
const compose = ['docker', 'compose', '--file', 'tests/docker-compose.yml', '--project-name', project]
// The environment every stack command carries: the process's own,
// unchanged — compose reads its interpolation variables (the suite's
// throwaway SSH key, the mirror probe) from the invoking environment.
// The host socket left with Docker-out-of-Docker, so nothing needs
// injecting here anymore.
const env = { ...process.env }

// The Bootstrap script's distinctive first log line (install_nix_profile in
// user-install.sh) — its absence proves a boot skipped provisioning.
const bootstrapMarker = 'Installing the default Nix profile'

// The resolved shape of a binary inside fnm's Node installation: a path in
// fnm's per-session multishell directory ending in its /bin name — what
// `command -v` prints on every surface that activated fnm. fnm places that
// directory under XDG_RUNTIME_DIR, which the image bakes as /run/user/1000,
// so the path is the same on every surface; before the image carried the
// variable, the multishell directory landed under the home instead. The m
// flag keeps ^/$ per-line for the CRLF the pty surface prints; single-line
// matches read it the same either way.
const fnmBin = (name: string) => new RegExp(`^/run/user/1000/fnm_multishells/\\S*/bin/${name}$`, 'm')

// The double-nesting gate, decided once at load: a suite run from inside a
// workspace talks to the rootless Embedded daemon, and a rootless daemon
// cannot host an Embedded daemon inside its own containers (the inner
// /etc/subuid range lies outside the outer user namespace's mapped range —
// newuidmap fails), so the Embedded-daemon tests can only run where the
// serving daemon is rootful.
// One docker info probe decides; the template rides a variable because Bun
// Shell would read the braces as its own expansion syntax. When the serving
// daemon reports rootless, exactly the Embedded-daemon tests skip with the
// reason printed below and everything else runs; when CI is set, the same
// condition throws instead, so the gate of record can never silently drop
// them. A failed probe (no reachable daemon at all) is never a skip: the
// flag stays down and the suite fails naturally at its first Docker
// command. The flag is the gate's reusable form, at both granularities the
// Embedded-daemon tests need: describe.skipIf(servingDaemonRootless) gates
// the whole `Embedded daemon` block, and test.skipIf(servingDaemonRootless)
// gates the single Embedded-daemon tests the later blocks carry beside
// their pre-existing tests.
const securityOptionsTemplate = '{{json .SecurityOptions}}'
let servingDaemonRootless = false
try {
  servingDaemonRootless = (await $`docker info --format ${securityOptionsTemplate}`.quiet().text()).includes('rootless')
} catch {
  // The probe itself failed: not a rootless daemon, therefore nothing to
  // skip over — the suite's own Docker commands will surface the failure.
}
if (servingDaemonRootless && process.env.CI) {
  throw new Error(
    'The serving daemon is rootless, so the Embedded daemon tests would skip; CI runs them against a rootful daemon and must never drop them.',
  )
}
if (servingDaemonRootless) {
  console.log('Serving daemon is rootless: skipping the Embedded daemon tests (double nesting).')
}

// The one sshd-readiness poll, shared by every boot the suite waits on
// outside compose's `up --wait` gate. The entrypoint execs sshd only after
// the boot's own steps (the runtime-directory repair, the nginx wait,
// provisioning or its skip), so sshd answering on /dev/tcp — the same probe
// the Tests stack's healthcheck uses — is the boot-done probe. bash has no
// long form for -c, and nothrow() resolves the exit code instead of
// throwing on the failed probes that make up the polling. The budget is
// the caller's: seconds for a skipped boot, the provisioning window for a
// bootstrap run.
const waitForSshd = async (bootingContainer: string, budgetMs: number) => {
  const probe = 'exec 3<>/dev/tcp/127.0.0.1/22'
  const probeOk = async () =>
    (await $`docker exec ${bootingContainer} bash -c ${probe}`.nothrow().quiet()).exitCode === 0
  const deadline = Date.now() + budgetMs
  while (!(await probeOk())) {
    if (Date.now() > deadline) throw new Error(`sshd never came up in ${bootingContainer}`)
    await Bun.sleep(1_000)
  }
}

// bun:test kills hooks after 5s by default; the --pull build fetches base
// images over the network and can take far longer, so every hook carries an
// explicit timeout.
beforeAll(async () => {
  // Defensive teardown first: the afterAll guarantee does not cover SIGKILL.
  await $`${compose} down --volumes --remove-orphans`.env(env).nothrow().quiet()
  // Not quiet: build progress echoes live, and a failure throws ShellError
  // with stderr attached.
  await $`${compose} build --pull`.env(env)
}, 1_900_000)

afterAll(async () => {
  await $`${compose} down --volumes --remove-orphans`.env(env).nothrow().quiet()
}, 120_000)

// The Dockerfile block verifies the Image contract: what the image alone
// delivers before the Bootstrap script ever runs — Nix itself, the slim
// runtime baseline, and none of the formerly baked toolchains. A one-off
// container of the workspace service stands in for a booted workspace — its
// entrypoint is replaced with `sleep infinity` so the first-boot install
// never happens, and --no-deps keeps nginx (a dependency only that install
// needs) out of it. The entrypoint group below is the exception: it boots
// the real entrypoint to pin its two boot modes.
describe('Dockerfile', () => {
  // compose exec resolves one-off `run` containers too (preferring a regular
  // `up` container when one exists); the only workspace container this
  // project ever runs is the one-off below.
  // The one-off's name derives from the project identity: container names
  // are Docker-global, so a fixed one would collide across worktrees — and
  // this block's defensive teardown would destroy the other run's container.
  const container = `${project}-dockerfile`
  // The built image, resolved by ID from the one-off below: the Tests stack
  // tags its builds project-scoped (no fixed image: tags anywhere), and an
  // ID names exactly the image this container runs.
  let image = ''

  // Commands default to the ubuntu user: it is the real consumer of
  // everything under /nix/ubuntu, so a mis-owned file fails here as it
  // would in production.
  const execInWorkspace = async (script: string, options: { asRoot: boolean } = { asRoot: false }) =>
    $`${compose} exec --user ${options.asRoot ? 'root' : 'ubuntu'} workspace bash -c ${script}`
      .env(env)
      .text()
      .then((stdout) => stdout.trim())

  beforeAll(async () => {
    // Defensive teardown first: the afterAll guarantee does not cover SIGKILL.
    await $`docker rm --force --volumes ${container}`.nothrow().quiet()
    await $`${compose} run --detach --name ${container} --no-deps --entrypoint sleep workspace infinity`.env(env)
    // inspect has no long-form template syntax; {{.Image}} yields the ID.
    image = (await $`docker inspect --format {{.Image}} ${container}`.text()).trim()
  }, 300_000)

  afterAll(async () => {
    await $`docker rm --force --volumes ${container}`.nothrow().quiet()
  }, 120_000)

  describe('nix', () => {
    test('runs through the image ENV PATH hook via bare docker exec', async () => {
      // No shell, no --user: the plainest exec surface, resolved purely by
      // the image ENV (PATH hook #1 of 3).
      const version = await $`docker exec ${container} nix --version`.text()
      expect(version.trim()).toMatch(/^nix \(Nix\) 2\.\d+(\.\d+)?$/)
    })

    test('resolves for the ubuntu user through compose exec', async () => {
      expect(await execInWorkspace('nix --version')).toMatch(/^nix \(Nix\) 2\.\d+(\.\d+)?$/)
    })

    test('nix.conf enables flakes and disables the sandbox', async () => {
      const conf = await execInWorkspace('cat ~/.config/nix/nix.conf')
      expect(conf.split('\n').map((line) => line.trim())).toContain('experimental-features = nix-command flakes')
      expect(conf.split('\n').map((line) => line.trim())).toContain('sandbox = false')
    })

    test('~/.nix-profile exists and points into the store', async () => {
      // readlink has no long options; -f resolves the whole chain.
      expect(await execInWorkspace('readlink -f ~/.nix-profile')).toMatch(/^\/nix\/store\//)
    })
  })

  describe('retired toolchains and managers', () => {
    // None of these resolve in the bare image: every toolchain and its
    // manager arrive with the default Nix profile at first boot — Docker
    // included, dockerd and dockerd-rootless beside its client in the
    // docker Bundle — and sudo is retired outright. command -v returns
    // non-zero when the command is absent, which would throw inside
    // execInWorkspace; `|| true` keeps the empty string as the assertion
    // input.
    test.each([
      'rustup',
      'rustc',
      'cargo',
      'go',
      'bun',
      'bunx',
      'docker',
      'dockerd',
      'dockerd-rootless',
      'shellcheck',
      'shfmt',
      'brew',
      'nvm',
      'sdk',
      'sudo',
    ])('%s does not resolve', async (command) => {
      expect(await execInWorkspace(`command -v ${command} || true`)).toBe('')
    })

    // test's file predicates are single characters; no long forms exist.
    test('the sudoers drop-in is gone', async () => {
      await execInWorkspace('test ! -e /etc/sudoers.d/ubuntu')
    })
  })

  describe('environment', () => {
    test('PATH leads with the Nix profile directories', async () => {
      const path = (await execInWorkspace('printenv PATH')).split(':')
      expect(path.slice(0, 3)).toEqual([
        '/nix/ubuntu/.nix-profile/bin',
        '/nix/ubuntu/.cargo/bin',
        '/nix/ubuntu/.local/bin',
      ])
    })

    // The UV_* defaults stay baked: uv installs through its official
    // installer outside the read-only store, so the image carries its
    // knobs. COREPACK_ENABLE_DOWNLOAD_PROMPT rides the same reasoning:
    // corepack downloads its package managers outside the store too, and
    // the prompt must stay off so a first download never blocks a
    // non-TTY shell. XDG_RUNTIME_DIR and DOCKER_HOST are baked for the
    // same user-independent reason: the rootless daemon's runtime
    // directory and socket are fixed properties of the image (ubuntu is
    // uid 1000), so every surface — the Environment mirror's projection
    // and a bare docker exec alike — reaches the daemon with no
    // per-surface wiring, while a Compose environment: override still
    // wins over both.
    test.each([
      ['COREPACK_ENABLE_DOWNLOAD_PROMPT', '0'],
      ['DOCKER_HOST', 'unix:///run/user/1000/docker.sock'],
      ['UV_COMPILE_BYTECODE', '1'],
      ['UV_MALWARE_CHECK', '1'],
      ['UV_MANAGED_PYTHON', '1'],
      ['UV_PREVIEW_FEATURES', 'python-install-default'],
      ['UV_PYTHON', '3.14'],
      ['UV_TORCH_BACKEND', 'cpu'],
      ['XDG_RUNTIME_DIR', '/run/user/1000'],
    ])('%s keeps its default', async (name, expected) => {
      expect(await execInWorkspace(`printenv ${name}`)).toBe(expected)
    })
  })

  describe('env loading', () => {
    test('the Env loader is executable', async () => {
      await execInWorkspace('test -x /etc/profile.d/01-home-bash-env.sh')
    })

    test('the Environment mirror is executable', async () => {
      await execInWorkspace('test -x /usr/local/bin/home-env-mirror')
    })

    // The interactive non-login surface AND the sshd-spawned command
    // surface: interactive shells read /etc/bash.bashrc in full, while
    // Debian's bash patch makes an `ssh host <cmd>` shell source it instead
    // of reading BASH_ENV — both stop at the file's non-interactive guard,
    // so the loader only works above it.
    test('/etc/bash.bashrc activates the Env loader above its non-interactive guard', async () => {
      const bashrc = await execInWorkspace('cat /etc/bash.bashrc')
      const loader = bashrc.indexOf('source /etc/profile.d/01-home-bash-env.sh')
      // Matched without the literal "${" so Biome does not mistake the
      // shell parameter expansion for a template placeholder.
      const guard = bashrc.indexOf('PS1-}" ] && return')
      expect(loader).toBeGreaterThanOrEqual(0)
      expect(guard).toBeGreaterThan(loader)
    })

    test('~/.bashrc is stock — no image wiring inside the home', async () => {
      // The retired wiring prepended hooks above ~/.bashrc's interactive
      // guard; grep exits non-zero on zero matches (and throws inside
      // execInWorkspace), so the result lands through a conditional echo.
      expect(
        await execInWorkspace('if grep --quiet nix-profile ~/.bashrc; then echo present; else echo absent; fi'),
      ).toBe('absent')
    })

    // The non-interactive SSH surface: sshd injects BASH_ENV into every
    // session — the only channel that reaches non-interactive bash, which
    // reads no init file of its own.
    test('sshd_config injects BASH_ENV into every session', async () => {
      await execInWorkspace(
        'grep --quiet "^SetEnv BASH_ENV=/etc/profile.d/01-home-bash-env.sh$" /etc/sshd/sshd_config_ubuntu',
      )
    })
  })

  describe('files and permissions', () => {
    test.each(['/usr/local/bin/docker-entrypoint', '/etc/sshd/sshd_config_ubuntu'])('%s exists', async (path) => {
      await execInWorkspace(`test -e ${path}`)
    })

    test('/run/sshd is a directory', async () => {
      await execInWorkspace('test -d /run/sshd')
    })

    // The Daemon controller is baked at the same 0755 as the entrypoint and
    // the Environment mirror. Resolution is proven on the barest surface —
    // a docker exec with no shell and no --user fanfare beyond the ubuntu
    // it must run as: Docker resolves the binary through the image's own
    // PATH, and the controller gets past its user check far enough to
    // answer with the daemonless status (stopped, exit 1 — it must never
    // report healthy in this daemonless one-off container).
    test('dockerd-ctl resolves on PATH through a bare docker exec at mode 755', async () => {
      const status = await $`docker exec --user ubuntu ${container} dockerd-ctl status`.nothrow().quiet()
      expect(status.stdout.toString().trim()).toBe('stopped')
      expect(status.exitCode).toBe(1)
      expect(await execInWorkspace('stat --format=%a /usr/local/bin/dockerd-ctl')).toBe('755')
    })

    test("/nix/ubuntu is ubuntu's home and is owned by ubuntu", async () => {
      expect((await execInWorkspace('getent passwd ubuntu')).split(':')[5]).toBe('/nix/ubuntu')
      expect(await execInWorkspace('stat --format=%U:%G /nix/ubuntu')).toBe('ubuntu:ubuntu')
    })

    // find's predicates are single characters; no long forms exist.
    // Symbolic links are excluded: Linux gives every symlink mode 0777 and
    // never consults those bits, so they carry no writable-file risk.
    test('nothing under /nix/ubuntu is group- or other-writable', async () => {
      expect(await execInWorkspace('find /nix/ubuntu ! -type l -perm /go+w -print -quit')).toBe('')
    })
  })

  describe('privileges', () => {
    test("ubuntu's password is locked", async () => {
      const status = await execInWorkspace('passwd --status ubuntu', {
        asRoot: true,
      })
      expect(status.split(/\s+/)[1]).toBe('L')
    })

    test('gosu reports its version', async () => {
      expect(await execInWorkspace('gosu --version', { asRoot: true })).toMatch(/^\d+\.\d+/)
    })

    test('gosu runs a command as ubuntu', async () => {
      expect(await execInWorkspace('gosu ubuntu id --user --name', { asRoot: true })).toBe('ubuntu')
    })
  })

  describe('image config', () => {
    const inspectConfig = async (configPath: string) => {
      const template = `{{json .Config.${configPath}}}`
      return JSON.parse(await $`docker inspect --format ${template} ${image}`.text())
    }

    test('ENTRYPOINT is the workspace entrypoint', async () => {
      expect(await inspectConfig('Entrypoint')).toEqual(['docker-entrypoint'])
    })

    // The entrypoint owns the default command (exec'ing sshd when invoked
    // with no arguments), so the image itself must declare none: a Cmd here
    // would re-introduce a second source of truth for the boot command.
    test('declares no CMD — the entrypoint owns the default command', async () => {
      expect(await inspectConfig('Cmd')).toBeNull()
    })

    test('declares /nix as a volume', async () => {
      expect(await inspectConfig('Volumes')).toEqual({ '/nix': {} })
    })

    test('the ENV declares the Nix PATH hook', async () => {
      const envPairs = (await inspectConfig('Env')) as string[]
      const pathPair = envPairs.find((pair) => pair.startsWith('PATH='))
      expect(pathPair).toStartWith('PATH=/nix/ubuntu/.nix-profile/bin:/nix/ubuntu/.cargo/bin:/nix/ubuntu/.local/bin')
    })
  })

  // The entrypoint contract: arguments replace the boot flow entirely (the
  // command runs directly, with no nginx wait and no provisioning before
  // it), and SKIP_USER_INSTALL=1 skips the first-boot provisioning while
  // the rest of the boot still runs. The project volume is fresh here (the
  // global hooks recreate it), so any provisioning path taken would show up
  // against a nginx that --no-deps never started.
  describe('entrypoint', () => {
    test('arguments replace the boot flow and run directly', async () => {
      // compose run has no long form for --rm.
      const version = await $`${compose} run --rm --no-deps workspace nix --version`.env(env).text()

      expect(version.trim()).toMatch(/^nix \(Nix\) 2\.\d+(\.\d+)?$/)
    }, 30_000)

    test('SKIP_USER_INSTALL=1 boots straight to sshd without provisioning', async () => {
      const skipContainer = `${project}-skip-install`
      // Defensive teardown first: a failed prior run may have left it behind.
      await $`docker rm --force --volumes ${skipContainer}`.nothrow().quiet()

      // No arguments, so main runs; no deps, so nginx is absent — without
      // the skip the entrypoint would sit waiting for it and sshd would
      // never come up within the poll window below.
      await $`${compose} run --detach --name ${skipContainer} --no-deps -e SKIP_USER_INSTALL=1 workspace`
        .env(env)
        .quiet()

      try {
        // Poll until sshd answers inside the container: sshd is the boot's
        // last step, so it is the skip-path boot-done probe (waitForSshd
        // above runs it; the budget stays short — nothing is provisioned).
        await waitForSshd(skipContainer, 30_000)

        // sshd answering with neither the bootstrap's marker line nor the
        // nginx wait line: the skip bypassed provisioning before any wait.
        const logs = await $`docker logs ${skipContainer}`.text()
        expect(logs).not.toContain(bootstrapMarker)
        expect(logs).not.toContain('Waiting for ')
      } finally {
        await $`docker rm --force --volumes ${skipContainer}`.nothrow().quiet()
      }
    }, 60_000)

    test('the entrypoint repairs a degraded runtime directory', async () => {
      const repairContainer = `${project}-runtime-repair`
      // Defensive teardown first: a failed prior run may have left it behind.
      await $`docker rm --force --volumes ${repairContainer}`.nothrow().quiet()

      // The damage a same-container restart leaves behind (where /run sits
      // on the writable layer rather than a tmpfs): the runtime directory
      // with the wrong owner and mode, the stale daemon files — PID file,
      // socket, rootlesskit state directory — and the daemon log the
      // repair must keep. The real entrypoint is exec'd after planting, so
      // the boot itself does the repair: no arguments, so main runs; no
      // deps, so nginx is absent — the skip keeps the boot from waiting
      // on it.
      const plantDamage = `mkdir --parents /run/user/1000
        printf '%s\\n' 999999 > /run/user/1000/dockerd.pid
        touch /run/user/1000/docker.sock
        mkdir --parents /run/user/1000/dockerd-rootless
        printf '%s\\n' 'level=info msg=stale-daemon-log' > /run/user/1000/dockerd.log
        chown root:root /run/user/1000
        chmod 0755 /run/user/1000
        exec docker-entrypoint`

      await $`${compose} run --detach --name ${repairContainer} --no-deps --entrypoint bash --env SKIP_USER_INSTALL=1 workspace -c ${plantDamage}`
        .env(env)
        .quiet()

      try {
        // Poll until sshd answers inside the container: sshd only comes up
        // once the entrypoint's boot — and its repair — has run
        // (waitForSshd above runs the probe).
        await waitForSshd(repairContainer, 30_000)

        // The repaired state, asserted from outside: owner and mode
        // re-asserted, the stale daemon files gone, the daemon log kept
        // whole. bash -c because stat/ls run one at a time otherwise; the
        // runtime directory must hold nothing but the log.
        const inRepair = async (script: string) =>
          $`docker exec ${repairContainer} bash -c ${script}`.text().then((stdout) => stdout.trim())
        expect(await inRepair('stat --format=%U:%G /run/user/1000')).toBe('ubuntu:ubuntu')
        expect(await inRepair('stat --format=%a /run/user/1000')).toBe('700')
        expect(await inRepair('ls --almost-all /run/user/1000')).toBe('dockerd.log')
        expect(await inRepair('cat /run/user/1000/dockerd.log')).toContain('msg=stale-daemon-log')
      } finally {
        await $`docker rm --force --volumes ${repairContainer}`.nothrow().quiet()
      }
    }, 60_000)
  })

  // Binary names differ from their apt packages: openssh-server is sshd.
  // ca-certificates, libatomic1 and systemd-standalone-sysusers ship no
  // everyday binary (systemd-sysusers is an admin tool, deliberately not
  // asserted on PATH); presence goes through dpkg.
  describe('system packages', () => {
    test.each(['sshd', 'curl', 'xz'])('%s is on PATH', async (command) => {
      await execInWorkspace(`command -v ${command}`)
    })

    test.each(['ca-certificates', 'libatomic1', 'systemd-standalone-sysusers'])(
      'package %s is installed',
      async (pkg) => {
        // dpkg-query exits non-zero (and throws here) when the package is
        // absent, so resolving at all is the check; the arch qualifier
        // (:amd64/:arm64) rides along in the package column.
        expect(await execInWorkspace(`dpkg-query --show ${pkg}`)).toMatch(new RegExp(`^${pkg}(:\\S+)?\\s`))
      },
    )
  })

  // The rootless Docker prerequisites: inert until first boot installs the
  // daemon through the docker Bundle, yet everything the Embedded daemon
  // needs that the read-only Nix store could never carry — setuid or
  // file-capability binaries (uidmap's helpers, demoted to file
  // capabilities below), the subordinate ID ranges those helpers map the
  // nested containers into, and a writable runtime directory for the
  // daemon's socket, PID file and state.
  describe('rootless Docker prerequisites', () => {
    test.each(['uidmap', 'libcap2-bin'])('package %s is installed', async (pkg) => {
      // dpkg-query exits non-zero (and throws here) when the package is
      // absent, so resolving at all is the check; the arch qualifier
      // (:amd64/:arm64) rides along in the package column.
      expect(await execInWorkspace(`dpkg-query --show ${pkg}`)).toMatch(new RegExp(`^${pkg}(:\\S+)?\\s`))
    })

    // Ubuntu ships both helpers 4755 (setuid-root); the image demotes them
    // to plain 0755. Inside a non-privileged container a setuid-root
    // helper fails with EPERM (it runs as euid 0, not as the user
    // namespace's owner), while the converted pair runs as ubuntu holding
    // only CAP_SETUID/CAP_SETGID — both already in Docker's default
    // capability set, which is why neither privileged: true nor cap_add
    // is ever needed.
    test.each(['newuidmap', 'newgidmap'])('%s is mode 755 with no setuid bit', async (binary) => {
      expect(await execInWorkspace(`stat --format=%a /usr/bin/${binary}`)).toBe('755')
    })

    test.each([
      ['/usr/bin/newuidmap', 'cap_setuid=ep'],
      ['/usr/bin/newgidmap', 'cap_setgid=ep'],
    ])('%s carries %s as a file capability', async (binary, capability) => {
      // getcap prints "<path> <capability>" for a file that carries one.
      expect(await execInWorkspace(`getcap ${binary}`)).toBe(`${binary} ${capability}`)
    })

    // Rootlesskit maps the nested containers' UIDs/GIDs from ubuntu's
    // 65,536-ID subordinate range; the base image ships the line already,
    // so the image's guarded provisioning must never append a duplicate —
    // exactly one line, not merely a present one.
    test.each(['/etc/subuid', '/etc/subgid'])('%s carries exactly one ubuntu line', async (file) => {
      expect(await execInWorkspace(`grep --count '^ubuntu:' ${file}`)).toBe('1')
      expect(await execInWorkspace(`grep '^ubuntu:' ${file}`)).toBe('ubuntu:100000:65536')
    })

    // The daemon's runtime directory (the baked XDG_RUNTIME_DIR): ubuntu's
    // own, closed to everyone else — the socket, PID file and rootlesskit
    // state directory live there.
    test('/run/user/1000 is ubuntu-owned with mode 700', async () => {
      expect(await execInWorkspace('stat --format=%U:%G /run/user/1000')).toBe('ubuntu:ubuntu')
      expect(await execInWorkspace('stat --format=%a /run/user/1000')).toBe('700')
    })
  })

  // The Runtime posture: the exact outer-container grants the Embedded
  // daemon needs, read off the one-off container this block already runs
  // (a compose run of the workspace service, so it carries exactly what the
  // Tests stack declares) — and the negatives that keep the retired
  // Docker-out-of-Docker shape out: no host socket mount, no GroupAdd.
  describe('runtime posture', () => {
    const inspectHostConfig = async (field: string) => {
      const template = `{{json .HostConfig.${field}}}`
      return JSON.parse(await $`docker inspect --format ${template} ${container}`.text())
    }

    test('the container is neither privileged nor granted extra capabilities', async () => {
      expect(await inspectHostConfig('Privileged')).toBe(false)
      // An unset CapAdd reads as null through the JSON template; either
      // shape means no capability joins Docker's default set.
      expect((await inspectHostConfig('CapAdd')) ?? []).toEqual([])
    })

    test('the AppArmor and seccomp profiles are unconfined', async () => {
      const securityOpt = (await inspectHostConfig('SecurityOpt')) as string[]
      expect(securityOpt).toContain('apparmor=unconfined')
      expect(securityOpt).toContain('seccomp=unconfined')
    })

    test('systempaths=unconfined leaves no masked or read-only paths', async () => {
      // Engine does not echo systempaths=unconfined in SecurityOpt: it
      // materializes as empty MaskedPaths and ReadonlyPaths.
      expect(await inspectHostConfig('MaskedPaths')).toEqual([])
      expect(await inspectHostConfig('ReadonlyPaths')).toEqual([])
    })

    test('/dev/net/tun is among the devices', async () => {
      const devices = (await inspectHostConfig('Devices')) as Array<{ PathOnHost: string }>
      expect(devices.some((device) => device.PathOnHost === '/dev/net/tun')).toBe(true)
    })

    // The host socket bind was the Docker-out-of-Docker channel; with the
    // Embedded daemon the only mounts left are the stack's own (the nix
    // volume), so the socket must not reappear among them.
    test('no host Docker socket is mounted', async () => {
      // The template rides a variable, like every inspect above: Bun Shell
      // would read the literal braces as its own expansion syntax.
      const template = '{{json .Mounts}}'
      const mounts = JSON.parse(await $`docker inspect --format ${template} ${container}`.text()) as Array<{
        Destination: string
      }>
      expect(mounts.some((mount) => mount.Destination === '/var/run/docker.sock')).toBe(false)
    })

    test('no supplementary group is added to the container', async () => {
      // The GroupAdd grant existed to reach the host socket's GID; with the
      // socket gone it has no reason to come back. An unset GroupAdd reads
      // as null through the JSON template — either unset or empty means no
      // group joins the container's process tree.
      expect((await inspectHostConfig('GroupAdd')) ?? []).toEqual([])
    })
  })
})

// The user-install block verifies the first-boot flow end to end: the real
// entrypoint fetches the Bootstrap script from the Web root and provisions
// the fresh /nix volume. `up --wait` gates on the workspace's sshd
// healthcheck — healthy by construction only once provisioning has finished,
// since sshd is the entrypoint's exec'd command — so the stack reaching a
// healthy state is itself the no-manual-steps acceptance check.
describe('user-install', () => {
  // The running workspace container's name, resolved once the stack is up:
  // compose derives it from the project identity (the fixed container_name
  // is gone), and one replica keeps the same derived name across the
  // restart and recreate cycles below. Resolving instead of deriving keeps
  // the suite independent of compose's naming scheme.
  let container = ''

  // The plainest surface: docker exec with no --user, resolved purely by the
  // image ENV (PATH hook #1 of 3). The bash -c wrapper only merges stderr
  // for tools that print their version there (grpcurl, kotlin, scala); bash
  // has no long-form options for -c, and the wrapper sources no init files,
  // so PATH resolution is identical to a bare exec.
  const execBare = async (script: string) =>
    $`docker exec ${container} bash -c ${script}`.text().then((stdout) => stdout.trim())

  // The ubuntu-user surface beside execBare (which is root): the Daemon
  // controller refuses root, so every Embedded-daemon check runs here — as
  // ubuntu, non-interactively, where the baked image ENV (the PATH hook and
  // XDG_RUNTIME_DIR/DOCKER_HOST) reaches the command the way a bare exec
  // delivers it. This is the surface every Embedded-daemon check runs on.
  const execUbuntu = async (script: string) =>
    $`docker exec --user ubuntu ${container} bash -c ${script}`.text().then((stdout) => stdout.trim())

  // The nothrow shape of the same ubuntu-user surface, for the checks whose
  // expected result is a non-zero exit (dockerd-ctl status on a stopped
  // daemon) and for teardowns that must not mask a failed assertion.
  const execUbuntuQuiet = async (script: string) =>
    $`docker exec --user ubuntu ${container} bash -c ${script}`.nothrow().quiet()

  // The two persistence markers the Embedded daemon block leaves behind for
  // the restart and recreate tests to consume: the tag of the image the
  // tests built (the `docker build` check builds and runs it) and the name
  // of the named volume holding a sentinel file. Both derive from the
  // project identity, like every other Docker-global name the suite makes
  // up, so parallel worktree runs stay apart.
  const builtImage = `${project}-built-image`
  const markerVolume = `${project}-marker-volume`

  // The interactive surface: as ubuntu (HOME=/nix/ubuntu from passwd),
  // bash -ic sources ~/.bashrc through its interactive region — where the
  // bootstrap's fnm eval lives (bash has no long form for -i either). Root
  // execs would get HOME=/root and miss the home wiring entirely (an admin
  // escape hatch, not a surface). The job-control noise bash prints without
  // a tty goes to stderr.
  const execInteractive = async (script: string) =>
    $`docker exec --user ubuntu ${container} bash -ic ${script}`.text().then((stdout) => stdout.trim())

  // mise prints a bare dated version (year.month.patch) on stdout; the
  // available-update notice it emits goes to stderr, which .text() drops —
  // the profile row and the SSH-surface test both match against this.
  const miseVersion = /^\d{4}\.\d+\.\d+/

  // The SSH-surface harness. A throwaway keypair is generated on the test
  // host; its public half rides the existing SSH_AUTHORIZED_KEY env var —
  // the Tests stack declares it under `environment`, so compose interpolates
  // it from this process — and the Bootstrap script's setup_ssh wires it
  // into authorized_keys on first boot. The Tests stack publishes sshd on a
  // random port bound to the host's loopback, resolved below through
  // `compose port`. Both are throwaway: the key directory goes in afterAll,
  // the port dies with the container in the global teardown's down.
  let keyDir = ''
  let keyPath = ''
  let sshPort = ''
  // The env every `up` against this stack must carry: a later `up` without
  // the key would look like config drift and recreate the container. Typed
  // wider than env's inferred literal so the key can join it.
  let stackEnv: Record<string, string | undefined> = env

  // The SSH target: 127.0.0.1, unconditionally. Wherever the suite is
  // supported, the daemon it talks to shares the runner's network namespace
  // — the host's own daemon on a plain host or the CI runner, the Embedded
  // daemon inside a workspace — and compose's builtin port driver binds
  // published ports inside that same namespace, so loopback always reaches
  // the port. (A runner that reaches a host daemon through a mounted socket
  // — the retired Docker-out-of-Docker shape — has no address that works:
  // that runner shape is unsupported, and such runs verify in CI.)
  const sshHost = '127.0.0.1'

  // Real-SSH helpers for the PATH-hook surfaces below. ssh has no long
  // options: -i names the identity, -p the port. BatchMode never prompts,
  // IdentitiesOnly ignores any agent, accept-new pins the container's host
  // key inside the throwaway key directory (not the host's known_hosts), and
  // LogLevel silences the added-host banner. Bun Shell expands an
  // interpolated array into separate arguments.
  const sshOptions = () => [
    '-i',
    keyPath,
    '-p',
    sshPort,
    '-o',
    'BatchMode=yes',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `UserKnownHostsFile=${join(keyDir, 'known_hosts')}`,
    '-o',
    'LogLevel=ERROR',
    '-o',
    'ConnectTimeout=15',
  ]

  // The login-shell surface: no remote command, so sshd execs ubuntu's shell
  // as `-bash` and it reads the script from stdin.
  const sshLogin = async (script: string) =>
    $`echo ${script} | ssh ${sshOptions()} ubuntu@${sshHost}`.text().then((stdout) => stdout.trim())

  // The non-interactive surface: `ssh host <cmd>`.
  const sshCommand = async (script: string) =>
    $`ssh ${sshOptions()} ubuntu@${sshHost} ${script}`.text().then((stdout) => stdout.trim())

  // The interactive surface, forced through a pty: with -tt and no remote
  // command, sshd execs the login shell attached to a terminal — the session
  // a human gets — so the shell is interactive and ~/.bashrc's interactive
  // region (fnm's eval) runs, which no other SSH surface reaches. The pty
  // echoes the piped input back (prompts and all, CRLF endings), so callers
  // assert with loose matches. The script needs a trailing `exit`: an
  // interactive shell sitting at its prompt ignores stdin EOF, so the piped
  // input alone never ends the session.
  const sshInteractive = async (script: string) =>
    $`printf '%s\n' ${script} exit | ssh -tt ${sshOptions()} ubuntu@${sshHost}`.text().then((stdout) => stdout.trim())

  beforeAll(async () => {
    keyDir = mkdtempSync(join(tmpdir(), 'rtx-workspace-tests-ssh-'))
    keyPath = join(keyDir, 'id_ed25519')
    // ssh-keygen has no long options; -q quiets the banner, -t names the
    // type, -N takes the (empty) passphrase, -C the comment, -f the file.
    await $`ssh-keygen -q -t ed25519 -N '' -C rtx-workspace-tests -f ${keyPath}`.quiet()
    stackEnv = { ...env, SSH_AUTHORIZED_KEY: readFileSync(`${keyPath}.pub`, 'utf8').trim() }

    // The full stack, nginx included — the entrypoint fetches the Bootstrap
    // script from it before provisioning can start. The effective ceiling
    // is the healthcheck budget (start_period 60s + 110 retries × 10s ≈
    // 19 min, many times the ~2 min measured first boot): a slow-network
    // boot surfaces as compose's own "unhealthy" failure, and
    // --wait-timeout is only a backstop beyond it.
    await $`${compose} up --detach --wait --wait-timeout 1500`.env(stackEnv)

    // The stack's container, by way of its ID: `compose ps --quiet` names
    // the running service's container, and inspect's {{.Name}} prints its
    // name with a leading slash that nothing strips.
    const containerId = (await $`${compose} ps --quiet workspace`.env(stackEnv).text()).trim()
    container = (await $`docker inspect --format {{.Name}} ${containerId}`.text()).trim().replace(/^\//, '')

    // The Tests stack publishes sshd on a random port bound to the host's
    // loopback (the only address the daemon serving this suite always
    // shares with the runner); `compose port` names it as `<address>:<port>`,
    // and the assertion pins the loopback binding itself — a move back to
    // every-interface fails here, not just downstream at the SSH calls.
    // stackEnv keeps every command against this stack interpolating from
    // the same environment.
    const published = (await $`${compose} port workspace 22`.env(stackEnv).text()).trim()
    expect(published).toMatch(/^127\.0\.0\.1:\d+$/)
    sshPort = published.split(':')[1] ?? ''
  }, 1_800_000)

  // The throwaway keypair leaves no residue; the published port goes with
  // the container in the global teardown's down.
  afterAll(() => {
    if (keyDir) rmSync(keyDir, { recursive: true, force: true })
  })

  describe('default profile', () => {
    // One row per default-profile tool, run on the bare-exec surface. The
    // expected shapes stay loose: versions float with nixpkgs-unstable by
    // design (ADR 0003). quarkus prints a bare version — at least
    // major.minor, with however many numeric parts the release carries
    // (four since 3.40.1.1); the gradle row pins the 9 line (the bundle
    // names gradle_9 explicitly, since the pinned registry carries both
    // majors side by side); the yq row asserts the Go implementation (the
    // nixpkgs yq-go rename gotcha); the compose and buildx rows pin the CLI
    // plugins the docker package bundles — the workspace speaks
    // `docker compose` and `docker buildx` out of the box, not just the
    // bare CLI — and the dockerd rows prove the daemon half landed: the
    // Embedded daemon's binaries resolve on PATH right after first boot.
    test.each([
      ['java --version', /GraalVM CE/],
      ['gradle --version', /Gradle 9\.\d+/],
      ['kotlin -version 2>&1', /Kotlin version \d+\.\d+/],
      ['mvn --version', /Apache Maven \d+\.\d+/],
      ['quarkus --version', /^\d+\.\d+(\.\d+)*$/],
      ['scala -version 2>&1', /Scala code runner version:? \d+\.\d+/],
      ['rustc --version', /^rustc \d+\.\d+/],
      ['cargo --version', /^cargo \d+/],
      ['go version', /^go version go\d+\.\d+/],
      ['php --version', /^PHP \d+\.\d+/],
      ['composer --version', /^Composer version \d+\.\d+/],
      ['bun --version', /^\d+\.\d+/],
      ['gh --version', /^gh version \d+/],
      ['git --version', /^git version \d+\.\d+/],
      ['glab --version', /^glab \d+\.\d+/],
      ['grpcurl --version 2>&1', /^grpcurl \d+\.\d+/],
      ['yq --version', /mikefarah/],
      ['shellcheck --version', /version: \d+\.\d+/],
      ['docker --version', /^Docker version \d+/],
      ['docker compose version', /Docker Compose version v?\d+\.\d+/],
      ['docker buildx version', /buildx v\d+\.\d+/],
      ['command -v dockerd', /^\/nix\/ubuntu\/\.nix-profile\/bin\/dockerd$/],
      ['command -v dockerd-rootless', /^\/nix\/ubuntu\/\.nix-profile\/bin\/dockerd-rootless$/],
      ['fnm --version', /^fnm \d+/],
      ['mise --version', miseVersion],
      ['ffmpeg -version', /^ffmpeg version \d+/],
      ['rg --version', /^ripgrep \d+/],
      ['rsync --version', /^rsync\s+version \d+/],
      ['tmux -V', /^tmux \d+/],
      ['jq --version', /^jq-\d+\.\d+/],
      ['less --version', /^less \d+/],
      ['man --version', /^man \d+\.\d+/],
      // The unfree add's binary (its own impure invocation, never the
      // union): newer releases also print an update notice below the
      // version line, so the match stays unanchored.
      ['acli --version', /acli version \d+\.\d+\.\d+/],
    ])(
      '%s runs',
      async (command, expected) => {
        expect(await execBare(command)).toMatch(expected)
      },
      60_000,
    )
  })

  describe('carve-outs', () => {
    // Outside the read-only store, on ~/.local/bin (PATH hook #1 covers
    // it): uv by its official installer, the agent CLIs by their vendor
    // scripts (they rewrite their own binary), the TWG CLI by Atlassian's
    // installer (its built-in upgrader rewrites the binary, which a store
    // path forbids).
    test.each([
      ['uv --version', /^uv \d+/],
      ['claude --version', /Claude Code/],
      ['opencode --version', /^opencode v\d+\.\d+\.\d+$/],
      ['twg --version', /^\d+\.\d+\.\d+$/],
    ])(
      '%s runs outside the store',
      async (command, expected) => {
        expect(await execBare(command)).toMatch(expected)
      },
      120_000,
    )

    test('twg resolves in ~/.local/bin on a fresh boot', async () => {
      expect(await execBare('command -v twg')).toBe('/nix/ubuntu/.local/bin/twg')
    }, 60_000)

    test("node resolves in an interactive shell with fnm's LTS default", async () => {
      expect(await execInteractive('node --version')).toMatch(/^v\d+\.\d+\.\d+/)
    }, 120_000)

    test("ruby resolves in an interactive shell with mise's 3.4 default", async () => {
      expect(await execInteractive('ruby --version')).toMatch(/^ruby 3\.4\.\d+/)
    }, 120_000)

    test('mise honors .ruby-version as an idiomatic version file', async () => {
      // The opt-in setting first (the parenthetical of the acceptance
      // criterion), then the end-to-end half: a .ruby-version pinning the
      // full patch version — resolved through mise, since the global config
      // only carries the 3.4 alias — must switch resolution onto that
      // version's own install dir, a path the bare alias never produces.
      // mise's activation wraps cd, so entering the directory re-resolves
      // even under bash -ic's non-tty prompt. The setting is per user: the
      // bootstrap writes it to ubuntu's config, and execBare is root
      // (HOME=/root — the final image stage sets no USER), where mise reads
      // no such setting; the interactive surface runs as ubuntu.
      expect(await execInteractive('mise settings get idiomatic_version_file_enable_tools')).toBe('["ruby"]')
      const resolved = await execInteractive(`v="$(mise current ruby)"
        d="$(mktemp --directory)"
        printf '%s\\n' "$v" > "$d/.ruby-version"
        cd "$d"
        command -v ruby`)
      expect(resolved).toMatch(/\/installs\/ruby\/3\.4\.\d+\/bin\/ruby$/)
    }, 120_000)

    test('fnm, node, its package managers, mise, ruby, profile tools and the carve-outs coexist in one shell', async () => {
      // command -v exits non-zero when any named command is missing, so
      // resolving all twelve at once is the check — one shell carrying the
      // Nix profile, fnm's Node with corepack's pnpm and yarn, mise's
      // Ruby, and the store-outside carve-outs.
      expect(
        (await execInteractive('command -v node java fnm mise ruby uv claude opencode twg corepack pnpm yarn')).split(
          '\n',
        ),
      ).toHaveLength(12)
    }, 120_000)

    test('node stays interactive-only, as nvm was', async () => {
      expect(await execBare('command -v node || true')).toBe('')
    }, 60_000)

    test('ruby stays interactive-only, as node is', async () => {
      expect(await execBare('command -v ruby || true')).toBe('')
    }, 60_000)

    // Corepack lives inside fnm's Node — bundled by Node up to 24, and from
    // 25 on installed into the Node by the bundle itself, since Node's
    // distributions stopped shipping it — so the node bundle makes the
    // three package-manager binaries real with zero nix duplication:
    // enable wrote the pnpm/yarn shims next to corepack (inside the Node
    // installation, so they persist with the volume), and install
    // --global pre-downloaded both as the defaults used outside projects
    // with a packageManager field. All three ride node's interactive-only
    // PATH, like node itself.
    test('corepack, pnpm and yarn resolve inside fnm in the interactive shell', async () => {
      for (const name of ['corepack', 'pnpm', 'yarn']) {
        expect(await execInteractive(`command -v ${name}`)).toMatch(fnmBin(name))
      }
      expect(await execInteractive('corepack --version')).toMatch(/^\d+\.\d+/)
    }, 120_000)

    test('pnpm and yarn run from the pre-installed defaults — no first-use download', async () => {
      // corepack announces a download ("Installing pnpm@…") on stdout —
      // the only stream this surface captures — ahead of any version it
      // must fetch; the whole-output match leaves no room for one — the
      // versions come straight from the cache the bootstrap's
      // `corepack install --global` filled.
      expect(await execInteractive('pnpm --version')).toMatch(/^\d+\.\d+\.\d+$/)
      expect(await execInteractive('yarn --version')).toMatch(/^\d+\.\d+\.\d+$/)
    }, 120_000)

    test('the bootstrap pinned both as corepack global defaults', async () => {
      // lastKnownGood.json is corepack's record of the versions
      // `corepack install --global` activated — the defaults outside
      // projects with a packageManager field.
      const pinned = JSON.parse(await execBare('cat /nix/ubuntu/.cache/node/corepack/lastKnownGood.json')) as Record<
        string,
        string
      >
      expect(pinned.pnpm).toMatch(/^\d+\.\d+/)
      expect(pinned.yarn).toMatch(/^\d+\.\d+/)
    }, 60_000)

    test('corepack, pnpm and yarn stay interactive-only with node', async () => {
      expect(await execBare('command -v corepack pnpm yarn || true')).toBe('')
    }, 60_000)
  })

  describe('retired managers', () => {
    test.each(['.nvm', '.sdkman', '.linuxbrew', 'linuxbrew'])(
      '%s left no remnants in the home directory',
      async (entry) => {
        await $`docker exec --user ubuntu ${container} test ! -e /nix/ubuntu/${entry}`
      },
      60_000,
    )

    test('brew, nvm and sdk do not resolve', async () => {
      expect(await execBare('command -v brew nvm sdk || true')).toBe('')
    }, 60_000)
  })

  // The signing setup's reachable path under the Tests stack: with no
  // GH_TOKEN (the dummy env keeps real secrets out), the first boot must
  // leave git signing entirely unconfigured — no key pair, no
  // allowed_signers, no signing config — while the pre-token lines
  // setup_git writes (the credential helper, insteadOf) still land. The
  // configured path needs a token with write:ssh_signing_key and stays
  // outside the suite (ADR 0009).
  describe('git signing', () => {
    // execBare runs as root, so the gitconfig is read by path, never
    // through --global/HOME; a missing key exits 1, which `|| true` folds
    // into the empty string the assertions expect.
    const gitConfigGet = async (key: string) =>
      execBare(`git config --file /nix/ubuntu/.gitconfig --get ${key} || true`)

    test('no GH_TOKEN leaves git signing unconfigured', async () => {
      expect(await execBare('git config --file /nix/ubuntu/.gitconfig --get-regexp "^url\\." || true')).toBe(
        'url.https://github.com/.insteadof git@github.com:',
      )
      expect(await gitConfigGet('user.signingkey')).toBe('')
      expect(await gitConfigGet('commit.gpgsign')).toBe('')
      expect(await gitConfigGet('tag.gpgsign')).toBe('')
      expect(await gitConfigGet('gpg.format')).toBe('')
      expect(await gitConfigGet('gpg.ssh.allowedSignersFile')).toBe('')
      expect(
        await execBare(
          'test ! -e /nix/ubuntu/.ssh/git_user_signing_key && test ! -e /nix/ubuntu/.ssh/git_user_signing_key.pub && test ! -e /nix/ubuntu/.ssh/allowed_signers && echo absent',
        ),
      ).toBe('absent')
    }, 60_000)
  })

  // The remaining shell surfaces, end to end through the real sshd. sshd
  // builds every session's environment from scratch (UsePAM no: the image ENV
  // never crosses it), so only the shell-init and BASH_ENV wiring below can
  // put the default profile and the mirrored environment on them.
  describe('SSH surfaces', () => {
    // A login shell runs /etc/profile, which resets PATH; the Env loader in
    // /etc/profile.d is what restores the profile.
    test('a login shell resolves and runs default-profile tools', async () => {
      expect(await sshLogin('command -v rg')).toBe('/nix/ubuntu/.nix-profile/bin/rg')
      expect(await sshLogin('rg --version')).toMatch(/^ripgrep \d+/)
    }, 60_000)

    // A bare `ssh host <cmd>` is a non-interactive bash that reads no init
    // file of its own — sshd's SetEnv hands it BASH_ENV, and the Env loader
    // it points at applies the PATH hooks.
    test('a bare ssh command resolves and runs them too', async () => {
      expect(await sshCommand('command -v jq')).toBe('/nix/ubuntu/.nix-profile/bin/jq')
      expect(await sshCommand('jq --version')).toMatch(/^jq-\d+/)
    }, 60_000)

    // acli, the unfree add's binary, rides the same profile PATH as every
    // other default-profile tool: it must resolve and report a version on
    // both surfaces (the bare docker exec half lives in the default-profile
    // rows above). Newer releases print an update notice below the version
    // line, so the match stays unanchored.
    test('acli resolves and reports a version on the SSH surfaces', async () => {
      expect(await sshLogin('command -v acli')).toBe('/nix/ubuntu/.nix-profile/bin/acli')
      expect(await sshCommand('acli --version')).toMatch(/acli version \d+\.\d+\.\d+/)
    }, 60_000)

    // The coding-agent surface: a non-interactive bash spawned locally under
    // an SSH-descended server (ZCode's Bash tool pattern) inherits BASH_ENV
    // and nothing else — exactly what a nested `bash -c` sees, and the
    // mirrored container environment through it.
    test('a non-interactive bash under SSH loads the mirrored environment', async () => {
      expect(await sshCommand('printenv BASH_ENV')).toBe('/etc/profile.d/01-home-bash-env.sh')
      expect(await sshCommand('bash -c "printenv UV_PYTHON"')).toBe('3.14')
    }, 60_000)

    // The tools this refresh added to the linux bundle, on both real SSH
    // surfaces: the login shell (the Env loader through /etc/profile.d)
    // resolves them, and the bare ssh command (the loader at the top of
    // /etc/bash.bashrc) runs them. grpcurl prints its version on stderr, so
    // the remote script merges the streams before matching.
    test.each(['glab', 'grpcurl'])(
      '%s resolves and runs on the SSH surfaces',
      async (command) => {
        expect(await sshLogin(`command -v ${command}`)).toBe(`/nix/ubuntu/.nix-profile/bin/${command}`)
        expect(await sshCommand(`${command} --version 2>&1`)).toMatch(new RegExp(`^${command} \\d+\\.\\d+`))
      },
      60_000,
    )

    // The linux bundle's vendor carve-out rides every PATH hook too: the
    // login shell reaches it through /etc/profile.d, the bare ssh command
    // through the loader at the top of /etc/bash.bashrc.
    test('the linux bundle carve-out resolves on the SSH surfaces', async () => {
      expect(await sshLogin('command -v twg')).toBe('/nix/ubuntu/.local/bin/twg')
      expect(await sshCommand('twg --version')).toMatch(/^\d+\.\d+\.\d+$/)
    }, 60_000)

    // The Docker environment on every SSH surface, the successor of the
    // socket-group regression: the environment being built from scratch, the
    // baked XDG_RUNTIME_DIR and DOCKER_HOST can only reach a surface through
    // the Env loader's projection — and the values name the Embedded
    // daemon's own socket, never a host one. The four surfaces are the ones
    // a developer (and a coding agent) actually type docker on.
    test('XDG_RUNTIME_DIR and DOCKER_HOST carry their baked values on every SSH surface', async () => {
      const baked = '/run/user/1000|unix:///run/user/1000/docker.sock'
      // The trailing \n in the format keeps the resolved pair on its own
      // line — on the pty surface a missing newline would run it into the
      // next prompt — and is trimmed away by the exact-match surfaces.
      const probe = `printf '%s|%s\\n' "$XDG_RUNTIME_DIR" "$DOCKER_HOST"`
      // The login shell (the Env loader through /etc/profile.d)…
      expect(await sshLogin(probe)).toBe(baked)
      // …the bare `ssh host <cmd>` shell (the loader at the top of
      // /etc/bash.bashrc)…
      expect(await sshCommand(probe)).toBe(baked)
      // …the interactive shell: the pty echoes the piped input back (CRLF
      // lines), so the resolved pair is matched per line, not compared
      // whole.
      expect(await sshInteractive(probe)).toMatch(/^\/run\/user\/1000\|unix:\/\/\/run\/user\/1000\/docker\.sock$/m)
      // …and the nested non-interactive bash — the coding-agent surface:
      // the outer command shell's single quotes keep the expansion for the
      // inner bash, which loads the environment through BASH_ENV.
      expect(await sshCommand(`bash -c 'printf "%s|%s\\n" "$XDG_RUNTIME_DIR" "$DOCKER_HOST"'`)).toBe(baked)
    }, 60_000)

    // The interactive-only carve-out wiring over the real sshd: fnm's eval
    // lives in ~/.bashrc's interactive region, which only an interactive
    // session reaches — a plain login or command session stops at the
    // non-interactive guards, so node resolving here proves the activation
    // came from that region and not from any PATH hook. The resolved path
    // carries fnm's fingerprint (the multishell directory its eval prepends
    // to PATH), and the version line proves the binary runs.
    test('a forced-pty session activates fnm and resolves node', async () => {
      const output = await sshInteractive('command -v node && node --version')
      expect(output).toMatch(fnmBin('node'))
      expect(output).toMatch(/^v\d+\.\d+\.\d+/m)
    }, 60_000)

    // mise rides the profile bin like every default-profile tool, so the
    // manager itself must resolve on both real SSH surfaces — only the
    // Rubies it manages stay interactive-only.
    test('mise resolves and runs on the SSH surfaces', async () => {
      expect(await sshLogin('command -v mise')).toBe('/nix/ubuntu/.nix-profile/bin/mise')
      expect(await sshCommand('mise --version')).toMatch(miseVersion)
    }, 60_000)

    // The same interactive-only wiring for Ruby: mise's activation sits in
    // ~/.bashrc's interactive region next to fnm's, and the resolved path
    // carries mise's fingerprint (the installs directory under
    // ~/.local/share/mise, outside the read-only store), with the version
    // line proving the precompiled binary runs.
    test('a forced-pty session activates mise and resolves ruby', async () => {
      const output = await sshInteractive('command -v ruby && ruby --version')
      expect(output).toMatch(/^\/nix\/ubuntu\/\.local\/share\/mise\/\S+\/bin\/ruby$/m)
      expect(output).toMatch(/^ruby 3\.4\.\d+/m)
    }, 60_000)

    // The node bundle's package managers on the same interactive surface:
    // corepack's shims ride node's fnm PATH, and the versions must come
    // from the pre-installed global defaults. The pty echoes the piped
    // input back (prompts and all, CRLF endings), so the second test
    // counts bare semver lines rather than positions — corepack announces
    // a download ahead of any version it must fetch, so exactly two (and
    // no banner) proves none happened.
    test('a forced-pty session resolves corepack, pnpm and yarn', async () => {
      const output = await sshInteractive('command -v corepack pnpm yarn')
      for (const name of ['corepack', 'pnpm', 'yarn']) {
        expect(output).toMatch(fnmBin(name))
      }
    }, 60_000)

    test('a forced-pty session runs pnpm and yarn without a first-use download', async () => {
      const output = await sshInteractive('pnpm --version && yarn --version')
      expect(output.match(/^\d+\.\d+\.\d+$/gm)).toHaveLength(2)
    }, 60_000)
  })

  // Git's external runtime dependencies: git shells out for its pager
  // (less by default), its editor (resolved through the EDITOR chain) and
  // its man reader (the man program), so the profile carries less and
  // man-db and the Env loader exports MANPATH and EDITOR=nano. The SSH
  // surfaces are where it pays off — sshd builds every session's
  // environment from scratch, so a resolved editor or manpath there can
  // only come from the loader.
  describe('git runtime dependencies', () => {
    test('git branch pages through less on a TTY surface', async () => {
      // script re-attaches the command to a fresh pty — the only way a
      // docker-exec surface becomes a TTY, which is the condition git
      // pages under. util-linux script has no long form for the typescript
      // file argument, and TERM is set explicitly because docker exec
      // carries none and less needs terminfo. git exports LESS=FRX into
      // the pager, so less quits by itself once the output fits one
      // screen and the pty never waits on input.
      const output = await execBare(`set -e
        work="$(mktemp --directory)"
        cd "$work"
        git init --quiet
        git config user.name 'Test User'
        git config user.email 'test@example.com'
        git commit --allow-empty --quiet --message init
        git branch side-branch
        env TERM=xterm script --quiet --command 'git branch' /dev/null
      `)
      expect(output).toContain('side-branch')
      expect(output).not.toContain('cannot run')
    }, 60_000)

    test('git help git renders a man page', async () => {
      // git execs man with its own man directory prepended to MANPATH, so
      // the rendered GIT(1) title is the man reader working end to end;
      // bare man output is plain text on a non-TTY stdout.
      expect(await execBare('git help git | head --lines=1')).toMatch(/^GIT\(1\)/)
    }, 60_000)

    test('the Env loader exports MANPATH on every shell surface', async () => {
      // Every component of MANPATH is the profile's man directory. Login
      // shells see it twice: ~/.profile sources the Nix profile's own
      // nix.sh hook, which prepends the same directory without a duplicate
      // check — a wart of the installer's script — and man searches each
      // entry in turn, so the duplicate never changes what it finds.
      const assertProfileManpath = (value: string) =>
        expect(new Set(value.split(':').filter((entry) => entry !== ''))).toEqual(
          new Set(['/nix/ubuntu/.nix-profile/share/man']),
        )
      assertProfileManpath(await sshLogin('printenv MANPATH'))
      assertProfileManpath(await sshCommand('printenv MANPATH'))
      assertProfileManpath(await execInteractive('printenv MANPATH'))
    }, 60_000)

    test('a bare man finds the profile man pages', async () => {
      // --where resolves the page's location without formatting it: the
      // profile's man hierarchy is where the default profile's pages land.
      expect(await sshCommand('man --where git-config')).toMatch(/\/share\/man\/man1\/git-config\.1/)
    }, 60_000)

    test('git resolves nano as its editor', async () => {
      // git var GIT_EDITOR prints the exact editor the GIT_EDITOR →
      // core.editor → VISUAL → EDITOR → vi chain lands on.
      expect(await sshLogin('git var GIT_EDITOR')).toBe('nano')
      expect(await sshCommand('git var GIT_EDITOR')).toBe('nano')
    }, 60_000)

    test('a commit message with nothing set reaches nano and comes back', async () => {
      // The end-to-end path: an SSH session (environment built by sshd from
      // scratch, so EDITOR can only be the loader's) runs git commit under
      // a pty, nano really opens COMMIT_EDITMSG, and Ctrl+X (printf's \x18
      // — printf has no long form for format escapes; the byte exits an
      // unmodified buffer without saving) brings it back so git aborts on
      // the empty message. A missing or unwired editor would instead die
      // with "unable to start editor" and never print the abort line.
      const output = await sshCommand(`cd "$(mktemp --directory)"
        git init --quiet
        git config user.name 'Test User'
        git config user.email 'test@example.com'
        printf '\\x18' | env TERM=xterm script --quiet --command 'git commit --allow-empty' /dev/null || true
      `)
      expect(output).toContain('Aborting commit due to empty commit message')
      expect(output).not.toContain('unable to start editor')
    }, 60_000)
  })

  // The Embedded daemon's tracer bullet — the thinnest complete path
  // through every layer. The daemon must be off after boot (strictly
  // on-demand), `dockerd-ctl start` brings it up, and the Embedded daemon —
  // sharing the workspace's filesystem — resolves **relative** bind mounts
  // from /nix/ubuntu, which is exactly what the retired host socket could
  // never do: a nested `docker run` reads a workspace file and the
  // workspace reads back a file the container wrote, `docker build` builds
  // from a relative context, and `docker compose up` starts a service
  // carrying a relative bind whose published port answers inside the
  // workspace. The block hands the stack on exactly as the
  // restart and recreate tests need it: the daemon left running and the two
  // markers in place (the `builtImage` tag and the `markerVolume` volume,
  // both defined at the user-install level above), and nothing else — the
  // nested compose service comes down after its check and the scratch
  // directories go in the afterAll. Every check runs on the ubuntu-user
  // surface, because the Daemon controller refuses root.
  describe.skipIf(servingDaemonRootless)('Embedded daemon', () => {
    test('the daemon is not running after boot', async () => {
      const status = await execUbuntuQuiet('dockerd-ctl status')
      expect(status.stdout.toString().trim()).toBe('stopped')
      expect(status.exitCode).toBe(1)
    }, 60_000)

    test('dockerd-ctl start brings the daemon up and docker info answers it', async () => {
      expect(await execUbuntu('dockerd-ctl start')).toMatch(/^dockerd-rootless started \(pid=\d+/)
      // The readiness proof the controller itself waits on: a live server
      // answering with its version (execUbuntu throws on any failure).
      expect(await execUbuntu('docker info --format {{.ServerVersion}}')).toMatch(/^\d+\.\d+/)
    }, 120_000)

    test('a nested docker run reads and writes a relative bind mount from /nix/ubuntu', async () => {
      // Relative means relative: the exec lands in /nix/ubuntu and the
      // mount source is ./embedded-run — a path that exists only inside the
      // workspace, so a host-side daemon would silently mount an empty
      // auto-created directory and both halves below would fail.
      const bothWays = await execUbuntu(`cd /nix/ubuntu
        mkdir --parents embedded-run
        echo from-the-workspace > embedded-run/in.txt
        docker run --rm --volume ./embedded-run:/work alpine:3.21 sh -c 'cat /work/in.txt && echo from-the-container > /work/out.txt'
        cat embedded-run/out.txt`)
      expect(bothWays).toBe('from-the-workspace\nfrom-the-container')
    }, 180_000)

    test('docker build builds from a relative context', async () => {
      // The test Dockerfile carries no # syntax= directive, so BuildKit
      // pulls no extra frontend; the tag is the image marker the restart
      // and recreate tests consume (builtImage, defined above).
      const built = await execUbuntu(`cd /nix/ubuntu
        mkdir --parents embedded-build
        printf 'FROM alpine:3.21\\nRUN echo built-by-the-tests > /marker\\n' > embedded-build/Dockerfile
        docker build --quiet --tag ${builtImage} ./embedded-build > /dev/null
        docker run --rm ${builtImage} cat /marker`)
      expect(built).toBe('built-by-the-tests')
    }, 300_000)

    test('docker compose up starts a service carrying a relative bind and a published port answers inside the workspace', async () => {
      // The compose file's ./ resolves against its own directory inside the
      // workspace; the daemon shares that filesystem, so the nested service
      // reads the real file. alpine:3.21 again — the one third-party image
      // the block pulls, reused by every check. Its busybox nc serves the
      // published port: -l listens, -k keeps accepting (the -e persistent
      // server), -e hands every connection to /bin/cat, which echoes it
      // straight back — no package fetched at test time. nc keeps PID 1 in
      // the foreground like the bare keep-alive command would, and it has
      // no long options (neither did tail). The port binds the workspace's
      // own loopback, above the privileged range.
      await execUbuntu(`cd /nix/ubuntu
        mkdir --parents embedded-compose/www
        printf 'served-from-the-workspace' > embedded-compose/www/index.txt
        printf '%s' 'services:
          web:
            image: alpine:3.21
            command: nc -lk -p 8080 -e /bin/cat
            volumes:
              - type: bind
                source: ./www
                target: /data
                read_only: true
            ports:
              - target: 8080
                host_ip: 127.0.0.1
                published: "18080"
                protocol: tcp
        ' > embedded-compose/compose.yaml
        cd embedded-compose
        docker compose up --detach`)
      try {
        expect(await execUbuntu('cd embedded-compose && docker compose exec web cat /data/index.txt')).toBe(
          'served-from-the-workspace',
        )
        // The published port answers inside the workspace — the daemon
        // binds it on the workspace's own loopback, and the echo comes back
        // from the nested container. Polling because the bind takes a
        // moment; the probe's read -t 5 keeps a silent peer from eating the
        // budget (bash has no long form for -c; nothrow() turns the failed
        // probes into exit codes for the loop).
        let echoed = ''
        for (let attempt = 0; attempt < 80 && !echoed; attempt++) {
          const probe = await execUbuntuQuiet(
            `exec 3<>/dev/tcp/127.0.0.1/18080 && printf 'echo-through-the-compose-port\\n' >&3 && read -t 5 -r line <&3 && printf '%s' "$line"`,
          )
          if (probe.exitCode === 0) echoed = probe.stdout.toString().trim()
          else await Bun.sleep(250)
        }
        expect(echoed).toBe('echo-through-the-compose-port')
      } finally {
        // The handoff contract: the nested service comes down after its
        // check, so the later blocks inherit a quiet daemon — quietly, so a
        // teardown failure never shadows the assertion's own failure.
        await execUbuntuQuiet('cd embedded-compose && docker compose down')
      }
    }, 180_000)

    test('the marker volume holds the file the restart and recreate tests read', async () => {
      await execUbuntu(`docker volume create ${markerVolume} > /dev/null
        docker run --rm --volume ${markerVolume}:/data alpine:3.21 sh -c "printf 'survives-recreate' > /data/sentinel.txt"`)
      expect(
        await execUbuntu(`docker run --rm --volume ${markerVolume}:/data alpine:3.21 cat /data/sentinel.txt`),
      ).toBe('survives-recreate')
    }, 120_000)

    // The daemon-quality checks and the lifecycle contract, proven where a
    // developer uses them: the SSH login shell and the bare `ssh host <cmd>`
    // surface (both defined at the user-install level above). Both helpers
    // throw on a non-zero remote exit — ssh propagates it — so a successful
    // return already pins exit 0; the unhealthy paths capture the exit code
    // in the remote script instead, with `printf 'exit=%s\n' "$?"`. From
    // here on every test below hands the daemon on in the state its name
    // promises, because the hand-off test at the end pins the state the
    // restart and recreate tests consume.
    test('docker info reports a rootless daemon on a native overlay driver with its data root on the /nix volume', async () => {
      // The format string rides a variable: Bun Shell would read the braces
      // of a literal template as its own expansion syntax — the same reason
      // the rootless gate's probe at the top of the file carries one.
      const infoFormat = 'driver={{.Driver}} root={{.DockerRootDir}} security={{json .SecurityOptions}}'
      const info = await execUbuntu(`docker info --format '${infoFormat}'`)
      // A native kernel overlay driver: Docker 29 reports the containerd
      // image store's driver as overlayfs, older engines as overlay2 — the
      // vfs fallback or fuse-overlayfs would mean the daemon lost the
      // unprivileged overlay mount this stack's Runtime posture provides.
      expect(/^driver=(\S+)/.exec(info)?.[1] ?? '').toMatch(/^(overlayfs|overlay2)$/)
      expect(info).toContain('root=/nix/ubuntu/.local/share/docker')
      expect(info).toContain('rootless')
    }, 60_000)

    test('the controller refuses root on a bare docker exec', async () => {
      // The exception to the SSH surfaces: root never SSHes into this
      // workspace, but a bare docker exec is the surface a root-side tool
      // gets. No bash -c wrapper: the controller binary itself is the
      // command, and nothrow/quiet captures its refusal as data.
      const refusal = await $`docker exec ${container} dockerd-ctl status`.nothrow().quiet()
      expect(refusal.exitCode).toBe(1)
      expect(refusal.stderr.toString()).toContain('dockerd-ctl must be run as the ubuntu user.')
    }, 60_000)

    test('dockerd-ctl start is idempotent on both SSH surfaces', async () => {
      // The daemon is already up here (the block's start test above brought
      // it), so a start must change nothing on either surface: the same
      // already-running line, exit 0.
      const alreadyRunning =
        /^dockerd-rootless is already running \(pid=\d+, host=unix:\/\/\/run\/user\/1000\/docker\.sock\)\.\nexit=0$/
      expect(await sshLogin(`dockerd-ctl start; printf 'exit=%s\\n' "$?"`)).toMatch(alreadyRunning)
      expect(await sshCommand(`dockerd-ctl start; printf 'exit=%s\\n' "$?"`)).toMatch(alreadyRunning)
    }, 120_000)

    test('dockerd-ctl status prints one line and exits 0 while healthy, on both SSH surfaces', async () => {
      const healthy = /^running \(pid=\d+, host=unix:\/\/\/run\/user\/1000\/docker\.sock\)\nexit=0$/
      expect(await sshCommand(`dockerd-ctl status; printf 'exit=%s\\n' "$?"`)).toMatch(healthy)
      expect(await sshLogin(`dockerd-ctl status; printf 'exit=%s\\n' "$?"`)).toMatch(healthy)
    }, 120_000)

    test('dockerd-ctl logs prints the daemon log on both SSH surfaces', async () => {
      // Bare logs prints the whole log: the controller's own launch markers
      // (one per start) and the daemon's words must both be in it. Extra
      // arguments ride through to tail.
      const logs = await sshLogin('dockerd-ctl logs')
      expect(logs).toContain('=== dockerd-ctl start (')
      expect(logs).toContain('level=info')
      expect(await sshCommand('dockerd-ctl logs --lines=1')).not.toBe('')
    }, 120_000)

    test('dockerd-ctl stop is idempotent on both SSH surfaces and status reports the daemon stopped', async () => {
      expect(await sshCommand('dockerd-ctl stop')).toMatch(/^dockerd-rootless stopped \(pid=\d+\)\.$/)
      // The second stop finds no PID file at all (the first removed it) —
      // the exact line that variant prints.
      expect(await sshLogin('dockerd-ctl stop')).toBe('dockerd-rootless is already stopped.')
      // The unhealthy half of the status contract: one word, exit 1.
      expect(await sshCommand(`dockerd-ctl status; printf 'exit=%s\\n' "$?"`)).toBe('stopped\nexit=1')
    }, 120_000)

    test('dockerd-ctl start brings the stopped daemon back and restart is stop then start', async () => {
      expect(await sshCommand('dockerd-ctl start')).toMatch(/^dockerd-rootless started \(pid=\d+/)
      // Both halves verbatim on one surface's stdout — the stopped line of
      // the stop, the started line of the fresh launch — and a healthy
      // one-line status after.
      expect(await sshLogin('dockerd-ctl restart')).toMatch(
        /^dockerd-rootless stopped \(pid=\d+\)\.\ndockerd-rootless started \(pid=\d+, host=/,
      )
      expect(await sshCommand('dockerd-ctl status')).toMatch(
        /^running \(pid=\d+, host=unix:\/\/\/run\/user\/1000\/docker\.sock\)$/,
      )
    }, 180_000)

    test('a SIGKILL on the daemon leaves status reporting stopped and start recovers', async () => {
      // The recorded PID is the controller's own notion of "the daemon": the
      // process the PID file names — the rootlesskit that dockerd-rootless
      // exec'd into. SIGKILL is the crash a developer cannot intercept (no
      // handler, no clean shutdown), so recovery must work from the on-disk
      // state alone; kill is a bash builtin with no long options.
      const pid = await sshCommand('cat /run/user/1000/dockerd.pid')
      expect(pid).toMatch(/^\d+$/)
      await sshCommand(`kill -s KILL ${pid}`)
      // The kill lands asynchronously for an observer, and the dead process
      // stays a zombie until the workspace's init reaps it — while it
      // lingers, the controller's PID-reuse guard legitimately counts the
      // recorded PID as alive, and `status` reports stopped only through its
      // readiness half. Poll until both the verdict (stopped, exit 1) and
      // the reaping (the PID gone — a zombie still answers kill -0) hold,
      // the same state a developer's delayed retry finds.
      let status = ''
      for (let attempt = 0; attempt < 40; attempt++) {
        status = await sshCommand(
          `dockerd-ctl status; printf 'exit=%s\\n' "$?"; if kill -0 ${pid} 2> /dev/null; then printf 'pid=live\\n'; else printf 'pid=gone\\n'; fi`,
        )
        if (status === 'stopped\nexit=1\npid=gone') break
        await Bun.sleep(500)
      }
      expect(status).toBe('stopped\nexit=1\npid=gone')
      // Recovery is a fresh launch — only the launch path prints "started".
      expect(await sshCommand('dockerd-ctl start')).toMatch(/^dockerd-rootless started \(pid=\d+/)
      expect(await sshCommand('dockerd-ctl status')).toMatch(
        /^running \(pid=\d+, host=unix:\/\/\/run\/user\/1000\/docker\.sock\)$/,
      )
    }, 180_000)

    // The test host speaks the echo protocol through a raw socket: the nc
    // server below talks no HTTP, so curl has nothing to probe with on this
    // side. The helper connects, sends one line and resolves with the
    // echoed line back — an empty string on any failure or silence (5 s),
    // so the caller's poll loop treats it exactly like its other failed
    // probes.
    const echoOverTcp = (port: number, line: string) =>
      new Promise<string>((resolve) => {
        const socket = netConnect({ host: '127.0.0.1', port })
        const done = (value: string) => {
          socket.destroy()
          resolve(value)
        }
        const timer = setTimeout(() => done(''), 5_000)
        socket.once('error', () => {
          clearTimeout(timer)
          done('')
        })
        socket.once('connect', () => socket.write(`${line}\n`))
        socket.once('data', (data: Buffer) => {
          clearTimeout(timer)
          done(data.toString().trim())
        })
      })

    test('a nested container publishing a port answers inside the workspace and over an SSH local forward', async () => {
      // Base alpine's busybox nc is the whole server: -l listens, -k keeps
      // accepting (the -e persistent server), -e hands every connection to
      // /bin/cat, which echoes it straight back — the one third-party image
      // the block pulls serves this check too, with no package fetched at
      // test time (busybox has no httpd, and nc has no long options). The
      // published port binds the workspace's loopback and sits well above
      // the privileged range. The container rides its ID, not a fixed name:
      // this daemon and its volume outlive this block, so a name could
      // collide with a stale container from an earlier run.
      const listener = await execUbuntu(
        'docker run --detach --rm --publish 127.0.0.1:18081:8080 alpine:3.21 nc -lk -p 8080 -e /bin/cat',
      )
      // The local half of the forward binds the test host, where another
      // worktree's suite may run beside this one — an ephemeral listener
      // reserves a free port and steps aside before ssh takes it. The type
      // leaves the bound port undefined-able, but a served socket always
      // has one: a missing port means the reservation itself failed.
      const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
      const tunnelPort = reserve.port
      if (tunnelPort === undefined) throw new Error('the ephemeral port reservation came back without a port')
      reserve.stop(true)
      // ssh has no long options for these: -N forwards only (no shell), -L
      // is the local forward, and ExitOnForwardFailure turns a failed bind
      // into a dead tunnel instead of a silent one.
      const tunnel = Bun.spawn(
        [
          'ssh',
          ...sshOptions(),
          '-N',
          '-o',
          'ExitOnForwardFailure=yes',
          '-L',
          `127.0.0.1:${tunnelPort}:127.0.0.1:18081`,
          `ubuntu@${sshHost}`,
        ],
        { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      )
      try {
        // Inside the workspace the published port is the workspace's own
        // loopback; the echo the tunnel must return, the workspace got
        // first. Polling because the published bind takes a moment, and the
        // probe's read -t 5 keeps a silent peer from eating the budget.
        let inside = ''
        for (let attempt = 0; attempt < 80 && !inside; attempt++) {
          const probe = await execUbuntuQuiet(
            `exec 3<>/dev/tcp/127.0.0.1/18081 && printf 'echo-through-the-workspace\\n' >&3 && read -t 5 -r line <&3 && printf '%s' "$line"`,
          )
          if (probe.exitCode === 0) inside = probe.stdout.toString().trim()
          else await Bun.sleep(250)
        }
        expect(inside).toBe('echo-through-the-workspace')
        let forwarded = ''
        for (let attempt = 0; attempt < 40 && !forwarded; attempt++) {
          // A tunnel that died (forward refused, port raced away) must not
          // buy the loop its full wait — the echo would never arrive.
          if (tunnel.exitCode !== null) break
          forwarded = await echoOverTcp(tunnelPort, 'echo-through-the-ssh-forward')
          if (!forwarded) await Bun.sleep(250)
        }
        expect(forwarded).toBe('echo-through-the-ssh-forward')
      } finally {
        // The hand-off: the service comes down, quietly, so a teardown
        // failure never shadows the assertions — the daemon stays running
        // for the blocks behind this one.
        tunnel.kill()
        await tunnel.exited
        await execUbuntuQuiet(`docker stop ${listener} > /dev/null`)
      }
    }, 240_000)

    test('the daemon is left running for the restart and recreate tests', async () => {
      expect(await execUbuntu('dockerd-ctl status')).toMatch(
        /^running \(pid=\d+, host=unix:\/\/\/run\/user\/1000\/docker\.sock\)$/,
      )
      // Both markers intact after the lifecycle dance: the stop, restart and
      // crash recovery above replaced the daemon process, never its data —
      // the built image and the named volume live on the /nix volume.
      expect(await execUbuntu(`docker run --rm ${builtImage} cat /marker`)).toBe('built-by-the-tests')
      expect(
        await execUbuntu(`docker run --rm --volume ${markerVolume}:/data alpine:3.21 cat /data/sentinel.txt`),
      ).toBe('survives-recreate')
    }, 180_000)

    afterAll(async () => {
      // Nothing but the daemon and the two markers carries past the block:
      // the scratch directories the run, build and compose checks made go
      // now (quietly — a teardown failure must not shadow a test failure).
      await execUbuntuQuiet(
        'rm --recursive --force /nix/ubuntu/embedded-run /nix/ubuntu/embedded-build /nix/ubuntu/embedded-compose',
      )
    }, 60_000)
  })

  describe('second boot', () => {
    // The daemon's half of the restart promise (spec decisions 4 and 11): a
    // restart is a boot — the entrypoint re-runs and never starts the
    // daemon — and its runtime-directory repair clears exactly the
    // ephemeral state a same-container restart would leave behind (/run
    // sits on the writable layer, not a tmpfs), keeping the daemon log as
    // the one file worth carrying across boots. Gated beside the
    // pre-existing test below, which must keep running under a rootless
    // serving daemon.
    test.skipIf(servingDaemonRootless)(
      'a restart stops the daemon, cleans the runtime directory, and dockerd-ctl start brings it back',
      async () => {
        // The flow's own precondition, never the Embedded daemon block's end
        // state: the daemon runs so the restart has something to stop.
        if ((await execUbuntuQuiet('dockerd-ctl status')).exitCode !== 0) {
          await execUbuntu('dockerd-ctl start')
        }

        // The restart itself, exactly the way the pre-existing test below
        // does it: compose restart re-runs the entrypoint in the same
        // container, and up --wait re-gates on the sshd healthcheck
        // (stackEnv keeps the create-time config, so no drift recreates it).
        await $`${compose} restart workspace`.env(env).quiet()
        await $`${compose} up --detach --wait --wait-timeout 600`.env(stackEnv)

        // The daemon reports stopped — the entrypoint never starts it…
        const status = await execUbuntuQuiet('dockerd-ctl status')
        expect(status.stdout.toString().trim()).toBe('stopped')
        expect(status.exitCode).toBe(1)
        // …the repair removed the stale socket, PID file and rootlesskit
        // state directory…
        const runtimeEntries = (await execUbuntu('ls --almost-all /run/user/1000')).split('\n')
        expect(runtimeEntries).not.toContain('docker.sock')
        expect(runtimeEntries).not.toContain('dockerd.pid')
        expect(runtimeEntries).not.toContain('dockerd-rootless')
        // …and the daemon log is still there.
        expect(runtimeEntries).toContain('dockerd.log')

        // One command brings the daemon back. From here on it runs again:
        // the pre-existing restart test below restarts the container itself
        // and never touches the daemon, so this leaves it unaffected.
        expect(await execUbuntu('dockerd-ctl start')).toMatch(/^dockerd-rootless started \(pid=\d+/)
      },
      300_000,
    )

    test('a restart skips provisioning and comes back with tools intact', async () => {
      // The entrypoint's already-bootstrapped detection (bun on PATH — the
      // default ENTRYPOINT_USER_INSTALL_CHECK sentinel) must skip the
      // Bootstrap script when the volume already carries it.
      // A restart re-runs the entrypoint — the second boot — without
      // touching the container (the recreate-with-kept-volume cycle is the
      // recreate block below).
      const since = new Date().toISOString()
      await $`${compose} restart workspace`.env(env).quiet()
      // up --wait re-gates on the sshd healthcheck: the restarted
      // workspace must come back healthy. stackEnv (not env) keeps the
      // interpolated SSH_AUTHORIZED_KEY identical to the create-time
      // config, so this up never sees drift and recreates the container.
      await $`${compose} up --detach --wait --wait-timeout 600`.env(stackEnv)

      // The bootstrap's marker line must not appear again…
      const logs = await $`docker logs --since ${since} ${container}`.text()
      expect(logs).not.toContain(bootstrapMarker)
      // …the Environment mirror did re-run with the entrypoint (a restart is
      // a boot): the regenerated file carries its generation header…
      expect(await $`docker exec --user ubuntu ${container} head --lines=1 /nix/ubuntu/.bash_env`.text()).toContain(
        'Generated at every boot',
      )
      // …and the provisioned tools must survive the restart.
      expect(await execBare('java --version')).toMatch(/GraalVM CE/)
    }, 300_000)
  })

  // The /nix volume's persistence promise: tear the stack down keeping
  // volumes, bring it back — the fresh container must boot straight to sshd
  // with every provisioned tool intact and the Bootstrap script never
  // re-running. The spike measured a ~6 s recreate boot; no timing is
  // asserted here, the absent marker line is the evidence.
  describe('recreate', () => {
    test('down keeping volumes, then up, boots provisioned without re-bootstrapping', async () => {
      // No --volumes: the named nix volume is exactly what must survive the
      // recreate.
      await $`${compose} down --remove-orphans`.env(stackEnv).quiet()
      // MIRROR_PROBE rides this up only: the recreated container gains a new
      // environment variable, and the Environment mirror must project it
      // onto the User environment file — asserted on the SSH surface, where
      // docker exec's native env would mask the mirror.
      const recreateEnv = { ...stackEnv, MIRROR_PROBE: 'mirrored' }
      await $`${compose} up --detach --wait --wait-timeout 600`.env(recreateEnv).quiet()

      // The recreate brought a new container with a new published port; the
      // SSH assertion below needs today's mapping, not the first boot's.
      // The binding stays on the loopback the harness pins at first boot.
      const republished = (await $`${compose} port workspace 22`.env(recreateEnv).text()).trim()
      expect(republished).toMatch(/^127\.0\.0\.1:\d+$/)
      sshPort = republished.split(':')[1] ?? ''

      // The new container's logs cover its whole life, so no --since: the
      // bootstrap's marker line must be absent…
      const logs = await $`docker logs ${container}`.text()
      expect(logs).not.toContain(bootstrapMarker)

      // …every default-profile tool and carve-out still resolves, one
      // command per name (node and ruby stay interactive-only, as ever)…
      const tools =
        'java gradle kotlin mvn quarkus scala rustup cargo go php composer bun gh git acli glab grpcurl yq shellcheck docker fnm mise ffmpeg rg rsync tmux jq uv claude opencode twg'.split(
          ' ',
        )
      const paths = (await execBare(`command -v ${tools.join(' ')}`)).split('\n')
      expect(paths).toHaveLength(tools.length)
      // …each from the kept volume — the profile bin or ~/.local/bin,
      // never the apt baseline…
      for (const path of paths) {
        expect(path).toMatch(/^\/nix\/ubuntu\/\.(nix-profile|cargo|local)\/bin\//)
      }
      // …the variable new to the recreated container reached the SSH surface
      // through the regenerated User environment file…
      expect(await sshCommand('printenv MIRROR_PROBE')).toBe('mirrored')
      // …and a representative tool runs.
      expect(await execBare('java --version')).toMatch(/GraalVM CE/)
    }, 300_000)

    // The daemon's half of the persistence promise (spec decision 11): the
    // kept /nix volume carries everything the Embedded daemon stored there,
    // so recreating the container keeps both markers — the built image and
    // the named volume — while the fresh container's runtime directory
    // starts clean (/run comes from the image, not the old container's
    // writable layer) and the daemon again takes one command to come back.
    // Gated beside the pre-existing test above, which must keep running
    // under a rootless serving daemon.
    test.skipIf(servingDaemonRootless)(
      'down keeping volumes, then up, boots with a clean runtime directory and the daemon markers intact',
      async () => {
        // The flow's own precondition, never the earlier block's end state
        // or the test beside this one: the daemon runs while the container
        // is torn down, the way a developer's recreate finds it.
        if ((await execUbuntuQuiet('dockerd-ctl status')).exitCode !== 0) {
          await execUbuntu('dockerd-ctl start')
        }

        // No --volumes: the named nix volume is exactly what must survive.
        await $`${compose} down --remove-orphans`.env(stackEnv).quiet()
        await $`${compose} up --detach --wait --wait-timeout 600`.env(stackEnv).quiet()

        // The recreate brought a new container with a new published port;
        // refresh it here so anything after this block that needs the SSH
        // surface reads today's mapping, not the first boot's. The binding
        // stays on the loopback the harness pins at first boot.
        const republished = (await $`${compose} port workspace 22`.env(stackEnv).text()).trim()
        expect(republished).toMatch(/^127\.0\.0\.1:\d+$/)
        sshPort = republished.split(':')[1] ?? ''

        // The fresh container's runtime directory starts clean — nothing in
        // it, the daemon's ephemeral state included.
        expect(await execUbuntu('ls --almost-all /run/user/1000')).toBe('')

        // One command brings the daemon back on the kept volume…
        expect(await execUbuntu('dockerd-ctl start')).toMatch(/^dockerd-rootless started \(pid=\d+/)
        // …and both markers the Embedded daemon block left are still there:
        // the built image (a missing one would fail the run with a pull
        // error) still prints its marker…
        expect(await execUbuntu(`docker run --rm ${builtImage} cat /marker`)).toBe('built-by-the-tests')
        // …and a container mounting the named volume still finds the file.
        expect(
          await execUbuntu(`docker run --rm --volume ${markerVolume}:/data alpine:3.21 cat /data/sentinel.txt`),
        ).toBe('survives-recreate')
        // Hand-off to bundle skips below: the daemon runs and both markers
        // are intact — that block tears the volume down at its end.
      },
      300_000,
    )
  })

  // The bundle gates end to end: a fresh volume provisioned with one
  // bundle's skip variable set must land every other bundle and leave the
  // skipped bundle's tools absent. Java is one skipped bundle — the
  // heaviest profile slice, so the boot also shows the skip paying for
  // itself — and golang and bun stand in for what must survive it: a
  // sibling profile bundle (the union installed the enabled packages
  // anyway) and the last vendor bundle (the tail completed, sentinel
  // included). Ruby is the other: its manager never joins the profile
  // union, and the interactive surface its activation wires must resolve
  // nothing either. The docker bundle is the third: skipped together with
  // every other bundle, it must still leave a workspace the Embedded
  // daemon can join later — one manual install away, never locked out.
  describe('bundle skips', () => {
    const skipContainer = `${project}-skip-bundle`

    // The bare surface bound to the one-off container below, in the shape
    // of execBare (which is bound to the stack's own running container).
    const execSkip = async (script: string) =>
      $`docker exec ${skipContainer} bash -c ${script}`.text().then((stdout) => stdout.trim())

    // The interactive surface in the same shape: as ubuntu, so ~/.bashrc —
    // where the skipped bundle's activation line would live — is sourced
    // (bash has no long form for -i either). The job-control noise bash
    // prints without a tty goes to stderr.
    const execSkipInteractive = async (script: string) =>
      $`docker exec --user ubuntu ${skipContainer} bash -ic ${script}`.text().then((stdout) => stdout.trim())

    // The ubuntu-user non-interactive surface bound to the same one-off
    // container, in the shape of execUbuntu: the Daemon controller refuses
    // root, so the docker-bundle-skip case's controller checks run here —
    // as ubuntu, with the baked image ENV and the boot's skip variables
    // (docker exec carries the container environment) reaching the command.
    const execSkipUbuntu = async (script: string) =>
      $`docker exec --user ubuntu ${skipContainer} bash -c ${script}`.text().then((stdout) => stdout.trim())

    // The nothrow shape of the same surface, for the one check whose
    // expected result is a non-zero exit: dockerd-ctl start refusing to run
    // while the docker binaries are missing.
    const execSkipUbuntuQuiet = async (script: string) =>
      $`docker exec --user ubuntu ${skipContainer} bash -c ${script}`.nothrow().quiet()

    // Provisioning gates sshd (the entrypoint execs it only once the
    // bootstrap finishes), so sshd answering inside the container is
    // itself the provisioning-done probe — waitForSshd runs it; only the
    // budget differs: the full provisioning window.
    const waitForProvisioning = async () => {
      await waitForSshd(skipContainer, 900_000)
    }

    // The shared boot shape of every test in the block: reset the project
    // (volumes included — the bundle variables shape provisioning only,
    // never a provisioned volume), then one fresh one-off under the given
    // skip variables — one --env pair each, so a case can boot with several
    // bundles off at once.
    const bootSkipContainer = async (...skipVariables: string[]) => {
      await $`${compose} down --volumes --remove-orphans`.env(env).quiet()
      // compose run (no --no-deps): nginx starts as the run's dependency
      // and serves the Web root this tree built, the one this boot fetches
      // the Bootstrap script from. Defensive teardown first: a failed
      // prior run may have left the container behind.
      await $`docker rm --force --volumes ${skipContainer}`.nothrow().quiet()
      const skipArguments = skipVariables.flatMap((skipVariable) => ['--env', skipVariable])
      await $`${compose} run --detach --name ${skipContainer} ${skipArguments} workspace`.env(env).quiet()
    }

    test('SKIP_USER_INSTALL_JAVA=1 provisions the rest without the java bundle', async () => {
      await bootSkipContainer('SKIP_USER_INSTALL_JAVA=1')

      try {
        await waitForProvisioning()

        // The bootstrap did run — the marker, not the global skip — and it
        // said so about the skipped bundle, under the exact variable name.
        const logs = await $`docker logs ${skipContainer}`.text()
        expect(logs).toContain(bootstrapMarker)
        expect(logs).toContain('Skipping the JAVA bundle (SKIP_USER_INSTALL_JAVA=1).')

        // …java never landed, while the enabled sibling bundle's packages
        // (golang, through the same profile union) and the final vendor
        // bundle (bun, the default sentinel's own command) did.
        expect(await execSkip('command -v java || true')).toBe('')
        expect(await execSkip('go version')).toMatch(/^go version go\d+\.\d+/)
        expect(await execSkip('bun --version')).toMatch(/^\d+\.\d+/)
      } finally {
        await $`docker rm --force --volumes ${skipContainer}`.nothrow().quiet()
      }
    }, 960_000)

    test('SKIP_USER_INSTALL_RUBY=1 provisions the rest without the ruby bundle', async () => {
      await bootSkipContainer('SKIP_USER_INSTALL_RUBY=1')

      try {
        await waitForProvisioning()

        const logs = await $`docker logs ${skipContainer}`.text()
        expect(logs).toContain(bootstrapMarker)
        expect(logs).toContain('Skipping the RUBY bundle (SKIP_USER_INSTALL_RUBY=1).')

        // …mise never joined the profile union (the bare surface rides the
        // image ENV PATH hook, so its absence is the union's omission),
        // and no interactive shell resolves ruby either — the bundle that
        // would wire the activation is the skipped one. The node bundle's
        // manager and the bun sentinel prove the rest completed.
        expect(await execSkip('command -v mise || true')).toBe('')
        expect(await execSkipInteractive('command -v ruby || true')).toBe('')
        expect(await execSkip('fnm --version')).toMatch(/^fnm \d+/)
        expect(await execSkip('bun --version')).toMatch(/^\d+\.\d+/)
      } finally {
        await $`docker rm --force --volumes ${skipContainer}`.nothrow().quiet()
      }
    }, 960_000)

    // The docker bundle skipped is never a lockout: the image alone keeps
    // the Embedded daemon's inert prerequisites (the Image contract's
    // rootless groundwork) and both baked variables, the Daemon controller
    // refuses to act while the binaries are missing — checking the binaries,
    // never the skip variable — and a later manual install just works, with
    // the skip still set in the environment. To keep the boot short, every
    // other skippable bundle is off too: the always-on linux bundle is all
    // this case needs. Gated like the other Embedded-daemon checks: a
    // rootless serving daemon cannot host the Embedded daemon this case
    // ends by starting.
    test.skipIf(servingDaemonRootless)(
      'SKIP_USER_INSTALL_DOCKER=1 skips the docker bundle and a later manual install still works',
      async () => {
        await bootSkipContainer(
          'SKIP_USER_INSTALL_DOCKER=1',
          'SKIP_USER_INSTALL_GOLANG=1',
          'SKIP_USER_INSTALL_JAVA=1',
          'SKIP_USER_INSTALL_NODE=1',
          'SKIP_USER_INSTALL_PHP=1',
          'SKIP_USER_INSTALL_PYTHON=1',
          'SKIP_USER_INSTALL_RUBY=1',
          'SKIP_USER_INSTALL_RUST=1',
          'SKIP_USER_INSTALL_CLAUDE=1',
          'SKIP_USER_INSTALL_OPENCODE=1',
          'SKIP_USER_INSTALL_BUN=1',
        )

        try {
          await waitForProvisioning()

          // The bootstrap did run — the marker, not the global skip — and
          // it said so about the skipped bundle, under the exact variable
          // name.
          const logs = await $`docker logs ${skipContainer}`.text()
          expect(logs).toContain(bootstrapMarker)
          expect(logs).toContain('Skipping the DOCKER bundle (SKIP_USER_INSTALL_DOCKER=1).')

          // None of the bundle's three binaries resolve — the bundle is
          // what delivers them; the image never carried any.
          expect(await execSkipUbuntu('command -v docker || true')).toBe('')
          expect(await execSkipUbuntu('command -v dockerd || true')).toBe('')
          expect(await execSkipUbuntu('command -v dockerd-rootless || true')).toBe('')

          // The Image contract's inert prerequisites all stayed: the
          // demoted uidmap helpers with their file capabilities, the ubuntu
          // subordinate-ID lines, and the runtime directory — everything
          // the daemon needs that the read-only store could never carry.
          expect(await execSkipUbuntu('stat --format=%a /usr/bin/newuidmap')).toBe('755')
          expect(await execSkipUbuntu('getcap /usr/bin/newuidmap')).toBe('/usr/bin/newuidmap cap_setuid=ep')
          expect(await execSkipUbuntu('stat --format=%a /usr/bin/newgidmap')).toBe('755')
          expect(await execSkipUbuntu('getcap /usr/bin/newgidmap')).toBe('/usr/bin/newgidmap cap_setgid=ep')
          expect(await execSkipUbuntu(`grep --count '^ubuntu:' /etc/subuid`)).toBe('1')
          expect(await execSkipUbuntu(`grep '^ubuntu:' /etc/subuid`)).toBe('ubuntu:100000:65536')
          expect(await execSkipUbuntu(`grep --count '^ubuntu:' /etc/subgid`)).toBe('1')
          expect(await execSkipUbuntu(`grep '^ubuntu:' /etc/subgid`)).toBe('ubuntu:100000:65536')
          expect(await execSkipUbuntu('stat --format=%U:%G /run/user/1000')).toBe('ubuntu:ubuntu')
          expect(await execSkipUbuntu('stat --format=%a /run/user/1000')).toBe('700')

          // Both baked variables are still exported, so the controller
          // would reach the daemon's socket the moment the binaries exist.
          expect(await execSkipUbuntu('printenv XDG_RUNTIME_DIR')).toBe('/run/user/1000')
          expect(await execSkipUbuntu('printenv DOCKER_HOST')).toBe('unix:///run/user/1000/docker.sock')

          // Until they do, start refuses with the missing-binary message —
          // not a refusal of the skip variable.
          const refused = await execSkipUbuntuQuiet('dockerd-ctl start')
          expect(refused.exitCode).toBe(1)
          expect(refused.stderr.toString()).toContain(
            'dockerd-rootless is not on PATH. Install the docker Bundle (nix profile add nixpkgs#docker).',
          )

          // The escape hatch: install Docker later, as the message says —
          // and the daemon just works, with the skip variable still set on
          // this very surface (docker exec carries the container
          // environment; the controller never looked at it).
          await execSkipUbuntu('nix profile add nixpkgs#docker')
          expect(await execSkipUbuntu('dockerd-ctl start')).toMatch(/^dockerd-rootless started \(pid=\d+/)
          expect(await execSkipUbuntu('printenv SKIP_USER_INSTALL_DOCKER')).toBe('1')
          expect(await execSkipUbuntu('docker info --format {{.ServerVersion}}')).toMatch(/^\d+\.\d+/)
        } finally {
          await $`docker rm --force --volumes ${skipContainer}`.nothrow().quiet()
        }
      },
      960_000,
    )
  })
})
