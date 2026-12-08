import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { $ } from 'bun'

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The Docker-free half of the Daemon controller's proofs: the helpers of the
// testable shape are lifted out of the script by name and driven through
// their outputs and exit codes, and the failure paths — the root refusal,
// the missing-binary message, the DOCKER_HOST refusal, a stale PID file —
// run the real script as a command against stand-in binaries on PATH, so no
// Docker and no daemon is involved anywhere. The static guards at the bottom
// keep the retired Docker-out-of-Docker shape out of the image files: the
// entrypoint and the Tests compose file can no longer name the host socket
// or the socket-group wiring.
describe('dockerd-ctl', () => {
  const scriptPath = join(import.meta.dir, '..', 'src', 'dockerd-ctl.sh')
  const script = readFileSync(scriptPath, 'utf8')

  // The script cannot be sourced (its tail dispatches a subcommand), so the
  // helpers are lifted by name into a standalone file, exactly the way the
  // Bootstrap script's unit tests lift theirs.
  const liftHelper = (name: string) => script.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0] ?? ''

  const helperNames = ['read_pid', 'pid_alive', 'host_matches_runtime', 'usage']

  // Absolute path to bash: the isolated-PATH runs below must resolve the
  // interpreter without any PATH at all.
  const bash = Bun.which('bash') ?? '/bin/bash'

  let workDir = ''
  let helpersPath = ''
  let binPath = ''
  let binWithDaemonPath = ''

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), 'rtx-workspace-dockerd-ctl-'))
    expect(helperNames.map(liftHelper), 'a lifted helper is missing from dockerd-ctl.sh — renamed?').not.toContain('')

    // The lifted helpers run with the controller's own error semantics; the
    // trailing "$@" dispatches to the function named by the first argument.
    helpersPath = join(workDir, 'helpers.sh')
    writeFileSync(helpersPath, `set -euo pipefail\n${helperNames.map(liftHelper).join('\n\n')}\n"$@"\n`)

    // Stand-in bin directory answering the controller's user probe. The
    // stub ignores its arguments and prints the configured answer, so an
    // unprivileged (or root) test process can play any user the script must
    // see; the default is ubuntu.
    binPath = join(workDir, 'bin')
    mkdirSync(binPath)
    writeFileSync(
      join(binPath, 'id'),
      `#!/bin/bash\nset -euo pipefail\nprintf '%s\\n' "\${DOCKERD_CTL_FAKE_ID:-ubuntu}"\n`,
    )
    chmodSync(join(binPath, 'id'), 0o755)

    // A second directory whose PATH carries the daemon binary (never run —
    // the controller only probes it with command -v) but no docker CLI, to
    // reach the second missing-binary message deterministically.
    binWithDaemonPath = join(workDir, 'bin-with-daemon')
    mkdirSync(binWithDaemonPath)
    writeFileSync(join(binWithDaemonPath, 'id'), readFileSync(join(binPath, 'id')))
    chmodSync(join(binWithDaemonPath, 'id'), 0o755)
    writeFileSync(join(binWithDaemonPath, 'dockerd-rootless'), '')
    chmodSync(join(binWithDaemonPath, 'dockerd-rootless'), 0o755)
  })

  afterAll(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true })
  })

  // A lifted helper run: the helpers file's trailing "$@" dispatches to the
  // function named by the first argument with the rest as its arguments.
  const runHelper = async (args: string[]) => {
    const proc = await $`${bash} ${helpersPath} ${args}`.nothrow().quiet()
    return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
  }

  // The controller as a command: the real script under bash, with a
  // stand-in-led PATH and a throwaway runtime directory. dockerHost is
  // always passed explicitly (empty string exercises the unset-defaulting
  // through ${DOCKER_HOST:-...}), so no ambient variable can leak in.
  const runCtl = async (
    args: string[],
    opts: { runtimeDir: string; dockerHost: string; path?: string; idAnswer?: string },
  ) => {
    const proc = await $`${bash} ${scriptPath} ${args}`
      .env({
        PATH: opts.path ?? `${binPath}:/usr/bin:/bin`,
        XDG_RUNTIME_DIR: opts.runtimeDir,
        DOCKER_HOST: opts.dockerHost,
        DOCKERD_CTL_FAKE_ID: opts.idAnswer ?? 'ubuntu',
      })
      .nothrow()
      .quiet()
    return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
  }

  // A fresh throwaway runtime directory per use, so PID files, logs and
  // sockets from one test never leak into another.
  const runtimeDir = () => mkdtempSync(join(workDir, 'rt-'))

  describe('read_pid', () => {
    test('prints the recorded PID for a well-formed PID file', async () => {
      const pidFile = join(runtimeDir(), 'dockerd.pid')
      writeFileSync(pidFile, '4242\n')
      const result = await runHelper(['read_pid', pidFile])
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe('4242')
    })

    test('fails on a garbage record', async () => {
      const pidFile = join(runtimeDir(), 'dockerd.pid')
      writeFileSync(pidFile, 'not-a-pid\n')
      const result = await runHelper(['read_pid', pidFile])
      expect(result.exitCode).toBe(1)
      expect(result.stdout).toBe('')
    })

    test('fails on a missing PID file', async () => {
      const result = await runHelper(['read_pid', join(runtimeDir(), 'dockerd.pid')])
      expect(result.exitCode).toBe(1)
      expect(result.stdout).toBe('')
    })
  })

  describe('pid_alive', () => {
    test('a dead PID is not alive', async () => {
      const proc = Bun.spawn(['true'])
      await proc.exited
      expect((await runHelper(['pid_alive', String(proc.pid)])).exitCode).toBe(1)
    })

    test('a live process whose comm is not rootlesskit is not the daemon', async () => {
      // The stand-in is an ordinary sleep: live, but executable something
      // else — the PID-reuse guard must reject it.
      const sleeper = Bun.spawn(['sleep', '30'])
      try {
        expect((await runHelper(['pid_alive', String(sleeper.pid)])).exitCode).toBe(1)
      } finally {
        sleeper.kill()
        await sleeper.exited
      }
    })
  })

  describe('host_matches_runtime', () => {
    const socketPath = '/run/user/1000/docker.sock'

    test('accepts the DOCKER_HOST the runtime directory implies', async () => {
      const result = await runHelper(['host_matches_runtime', socketPath, 'unix:///run/user/1000/docker.sock'])
      expect(result.exitCode).toBe(0)
    })

    test('rejects a different unix socket', async () => {
      const result = await runHelper(['host_matches_runtime', socketPath, 'unix:///tmp/elsewhere/docker.sock'])
      expect(result.exitCode).toBe(1)
    })

    test('rejects a host that names no unix socket at all', async () => {
      const result = await runHelper(['host_matches_runtime', socketPath, 'tcp://127.0.0.1:2375'])
      expect(result.exitCode).toBe(1)
    })
  })

  describe('usage', () => {
    test('prints the one-line usage on stderr', async () => {
      expect((await runHelper(['usage'])).stderr).toContain('Usage: dockerd-ctl')
    })
  })

  describe('failure paths', () => {
    test('refuses to run as root with a clear error', async () => {
      // The stand-in id answers root: the controller must refuse whatever
      // user the test process really is.
      const result = await runCtl(['status'], { runtimeDir: runtimeDir(), dockerHost: '', idAnswer: 'root' })
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('dockerd-ctl must be run as the ubuntu user')
    })

    test('no arguments prints usage and exits non-zero', async () => {
      const result = await runCtl([], { runtimeDir: runtimeDir(), dockerHost: '' })
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('Usage: dockerd-ctl')
    })

    test('an unknown subcommand prints usage and exits non-zero', async () => {
      const result = await runCtl(['frobnicate'], { runtimeDir: runtimeDir(), dockerHost: '' })
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('Usage: dockerd-ctl')
    })

    test('start with Docker absent names the missing daemon binary and points at nix profile add nixpkgs#docker', async () => {
      // The isolated PATH carries the stand-in id only: neither binary
      // resolves, and nothing else external runs before the refusal. The
      // empty DOCKER_HOST rides the ${DOCKER_HOST:-...} defaulting first.
      const result = await runCtl(['start'], { runtimeDir: runtimeDir(), dockerHost: '', path: binPath })
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('dockerd-rootless is not on PATH')
      expect(result.stderr).toContain('nix profile add nixpkgs#docker')
    })

    test('start with only the daemon binary present names the missing docker CLI', async () => {
      const result = await runCtl(['start'], { runtimeDir: runtimeDir(), dockerHost: '', path: binWithDaemonPath })
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('docker is not on PATH')
    })

    test('status over a stale PID file reports stopped and exits non-zero', async () => {
      const rt = runtimeDir()
      writeFileSync(join(rt, 'dockerd.pid'), '999999999\n')
      const result = await runCtl(['status'], { runtimeDir: rt, dockerHost: `unix://${rt}/docker.sock` })
      expect(result.exitCode).toBe(1)
      expect(result.stdout.trim()).toBe('stopped')
    })

    test.each(['start', 'restart', 'status'])(
      '%s refuses when DOCKER_HOST names a different unix socket',
      async (subcommand) => {
        const result = await runCtl([subcommand], { runtimeDir: runtimeDir(), dockerHost: 'unix:///tmp/other.sock' })
        expect(result.exitCode).toBe(1)
        expect(result.stderr).toContain('override DOCKER_HOST and XDG_RUNTIME_DIR together')
      },
    )

    // The two file-bound commands skip the host check on purpose: they work
    // on files, never on the socket, so a mismatch must not lock the
    // operator out of stopping the daemon or reading its log.
    test('stop still works when DOCKER_HOST disagrees', async () => {
      const result = await runCtl(['stop'], { runtimeDir: runtimeDir(), dockerHost: 'unix:///tmp/other.sock' })
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('already stopped')
    })

    test('logs still works when DOCKER_HOST disagrees', async () => {
      const rt = runtimeDir()
      writeFileSync(join(rt, 'dockerd.log'), 'log line one\n')
      const result = await runCtl(['logs'], { runtimeDir: rt, dockerHost: 'unix:///tmp/other.sock' })
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('log line one')
    })

    test('nothing in the controller inspects the docker Bundle skip variable', () => {
      // The check-binaries contract, not the Bundle gate: comments are
      // dropped first, so prose about the skip variable stays harmless.
      const code = script
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n')
      expect(code).not.toContain('SKIP_USER_INSTALL')
    })
  })
})

// The static guards: the removal of the host Docker socket cannot be undone
// by accident. The entrypoint once enrolled ubuntu in the socket's group and
// the Tests stack bind-mounted the socket; the Embedded daemon replaced both,
// and these guards keep any of it from creeping back.
describe('static guards', () => {
  const entrypointPath = join(import.meta.dir, '..', 'src', 'docker-entrypoint.sh')
  const composePath = join(import.meta.dir, 'docker-compose.yml')

  // Comments are dropped first, so prose that explains the embedded model
  // stays harmless — the way the Bootstrap script's static curl test reads
  // its script.
  const code = (source: string) =>
    source
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n')

  test('the entrypoint names no host Docker socket and no socket-group helper', () => {
    const source = code(readFileSync(entrypointPath, 'utf8'))
    expect(source).not.toContain('ensure_docker_socket_group')
    // The one socket the boot may name is the Embedded daemon's own, under
    // the baked XDG_RUNTIME_DIR — the runtime-directory repair removes the
    // stale one a same-container restart leaves. Any other path is the
    // retired host socket (or some other foreign daemon's socket) coming
    // back.
    const sockets = [...source.matchAll(/[\w./-]*docker\.sock/g)].map((match) => match[0].replace(/^\/+/, '/'))
    for (const socket of sockets) {
      expect(socket).toBe('/run/user/1000/docker.sock')
    }
  })

  test('the Tests compose file declares no host socket mount and no group_add', () => {
    const source = code(readFileSync(composePath, 'utf8'))
    expect(source).not.toContain('/var/run/docker.sock')
    // The socket's group grant rode compose's group_add; with the socket
    // gone the key has no reason to exist in the file at all.
    expect(source).not.toContain('group_add')
  })
})
