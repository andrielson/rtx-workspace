import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { $ } from 'bun'

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The unit complement to the Docker suite's end-to-end user-install block:
// the Bootstrap script's shared curl wrapper is the single funnel for every
// vendor-installer fetch, and its retry contract is checkable without a
// boot — as are the bundle gate's exactly-'1' skip contract and the pure
// helpers behind the git-signing setup. The script cannot be sourced (its
// tail provisions a home directory), so each is lifted out of the script
// text by name into standalone files that run them with the bootstrap's own
// error semantics.
describe('user-install', () => {
  const script = readFileSync(join(import.meta.dir, '..', 'src', 'user-install.sh'), 'utf8')

  // All lifts anchor on the definition line and the column-0 closing
  // brace, so Prettier wrapping a body into multiple lines stays harmless.
  const liftHelper = (name: string) => script.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0] ?? ''

  // The always-on (linux) package union: the bare packages+=(...) array of
  // nixpkgs#-only entry lines, anchored so the bundle_packages helper's
  // packages+=("${@}") never matches.
  const alwaysOnPackages = script.match(/packages\+=\(\n((?:\s+nixpkgs#[^\n]+)+)\n\s*\)/)?.[1] ?? ''
  const wrapper = liftHelper('_curl')
  const gate = liftHelper('bundle_enabled')

  // The pure helpers behind the git-signing setup — the identity
  // fallbacks, the allowed_signers principal, the enable predicate —
  // lifted by name the same way, into one file whose trailing "$@" lets
  // the first argument name the function under test.
  const helperNames = ['_identity_name', '_identity_email', '_allowed_signers_principal', '_git_signing_enabled']
  const helpers = helperNames.map(liftHelper).join('\n\n')

  let workDir = ''
  let certPath = ''
  let keyPath = ''
  let wrapperPath = ''
  let gatePath = ''
  let helpersPath = ''

  beforeAll(async () => {
    expect(wrapper, '_curl wrapper not found in user-install.sh — renamed?').not.toBe('')
    expect(gate, 'bundle_enabled gate not found in user-install.sh — renamed?').not.toBe('')
    workDir = mkdtempSync(join(tmpdir(), 'rtx-workspace-user-install-'))

    // The wrapper pins --proto '=https', so the stand-in vendor endpoint
    // must speak real TLS. One throwaway self-signed certificate with a
    // 127.0.0.1 SAN; curl trusts it through a --cacert passed after the
    // URL — the wrapper forwards "$@" verbatim, and curl accepts options
    // after the URL. openssl has no long options.
    certPath = join(workDir, 'cert.pem')
    keyPath = join(workDir, 'key.pem')
    await $`openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 -keyout ${keyPath} -out ${certPath}`.quiet()

    wrapperPath = join(workDir, 'wrapper.sh')
    writeFileSync(wrapperPath, `set -euo pipefail\n${wrapper}\n_curl "$@"\n`)

    gatePath = join(workDir, 'gate.sh')
    writeFileSync(gatePath, `set -euo pipefail\n${gate}\nbundle_enabled "$@"\n`)

    expect(helperNames.map(liftHelper), 'a lifted helper is missing from user-install.sh — renamed?').not.toContain('')
    helpersPath = join(workDir, 'helpers.sh')
    writeFileSync(helpersPath, `set -euo pipefail\n${helpers}\n"$@"\n`)
  }, 30_000)

  afterAll(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true })
  })

  // A stand-in vendor endpoint: loopback HTTPS that answers `failFirst`
  // requests with `status` (forever, when Infinity) and every later one
  // with a trivial installer body. `hits` counts requests so the
  // assertions can see whether a retry happened.
  const vendorEndpoint = (failFirst: number, status: number) => {
    const hits = { count: 0 }
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
      fetch: () => {
        hits.count += 1
        if (hits.count <= failFirst) return new Response('service unavailable', { status })
        return new Response('echo installer-ran\n')
      },
    })
    return {
      hits,
      url: `https://127.0.0.1:${server.port}/install`,
      stop: () => server.stop(true),
    }
  }

  const fetchThroughWrapper = async (url: string) => {
    const proc = await $`bash ${wrapperPath} ${url} --cacert ${certPath}`.nothrow().quiet()
    return proc.exitCode
  }

  // A lifted helper run: the helpers file's trailing "$@" dispatches to the
  // function named by the first argument with the rest as its arguments.
  // The printf helpers speak pure stdout (no trailing newline); the
  // predicate speaks exit status.
  const runHelper = async (args: string[]) => {
    const proc = await $`bash ${helpersPath} ${args}`.nothrow().quiet()
    return { exitCode: proc.exitCode, stdout: proc.stdout.toString() }
  }

  describe('curl wrapper', () => {
    test('is the only curl invocation in the Bootstrap script', () => {
      // Command position only — the curl at the start of a line (after
      // indentation) or behind a pipe. \b does not split _curl (the
      // underscore is a word character), and nixpkgs#curl in the profile
      // list is a package name, not an invocation; comments are dropped
      // first. One match means every vendor fetch funnels through the
      // wrapper.
      const curlInvocations = script
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .filter((line) => /^(\s*|\|\s*)curl\b/.test(line))
      expect(curlInvocations).toHaveLength(1)
    })

    test('retries transient errors while permanent ones stay fatal', () => {
      // The invocation only: the wrapper's comment prose may name the
      // very flags the assertions reason about.
      const invocation = wrapper
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n')
      expect(invocation).toContain('--retry')
      expect(invocation).toContain('--retry-connrefused')
      expect(invocation).not.toContain('--retry-all-errors')
    })
  })

  // The TWG CLI rides the always-on linux bundle as its vendor carve-out:
  // no skip gate (linux has no skip variable), and the install must stay
  // unattended — first boot runs with no tty. The installer line therefore
  // goes through the shared wrapper, carries consent (--yes), skips the
  // OAuth login (it reads /dev/tty) and skips the agent-skills writes
  // (their harness homes belong to skippable bundles), landing the binary
  // in ~/.local/bin where its built-in upgrader can rewrite it.
  describe('twg installer', () => {
    const installer = liftHelper('install_twg')
    const bundles = liftHelper('install_bundles')

    test('fetches the documented installer through the shared wrapper, unattended', () => {
      expect(installer, 'install_twg not found in user-install.sh — renamed?').not.toBe('')
      expect(installer).toContain('_curl https://teamwork-graph.atlassian.com/cli/install | bash -s --')
      expect(installer).toContain('--yes')
      expect(installer).toContain('--skip-login')
      expect(installer).toContain('--skip-skills')
      expect(installer).not.toContain('--version')
    })

    test('runs among the linux setup steps, after the SSH setup and before the vendor bundles', () => {
      const sshIndex = bundles.indexOf('setup_ssh')
      const twgIndex = bundles.indexOf('install_twg')
      const firstVendorBundle = bundles.indexOf('run_bundle PYTHON')
      expect(sshIndex).toBeGreaterThanOrEqual(0)
      expect(twgIndex).toBeGreaterThan(sshIndex)
      expect(firstVendorBundle).toBeGreaterThan(twgIndex)
    })
  })

  // Git resolves its pager and its man reader from PATH — no config can
  // substitute for the binaries — so both must ride the always-on union.
  // The block is lifted as the bare packages+=(...) array, never a
  // bundle_packages() call: a dependency landing behind a skip variable
  // would vanish from volumes provisioned with that bundle skipped.
  describe('linux bundle', () => {
    test('package union is found in the Bootstrap script', () => {
      expect(alwaysOnPackages, 'the linux bundle packages block not found in user-install.sh — restructured?').not.toBe(
        '',
      )
    })

    test.each(['nixpkgs#less', 'nixpkgs#man-db'])('%s is in the always-on union', (pkg) => {
      expect(alwaysOnPackages).toContain(pkg)
    })
  })

  // The ruby bundle's store half: mise rides the RUBY-gated profile union —
  // the nixpkgs package ships the marker that disables mise self-update, so
  // unlike the self-rewriting carve-outs it is store-safe by construction —
  // and its setup wires the interactive activation the fnm precedent set,
  // enables .ruby-version as an idiomatic version file, and preinstalls a
  // default Ruby.
  describe('ruby bundle', () => {
    const setup = liftHelper('setup_ruby')
    const bundles = liftHelper('install_bundles')

    test('setup_ruby is found in the Bootstrap script', () => {
      expect(setup, 'setup_ruby not found in user-install.sh — renamed?').not.toBe('')
    })

    test('wires mise activation into the interactive init, the fnm pattern', () => {
      // The whole eval line must land in ~/.bashrc single-quoted:
      // $(mise activate bash) has to run when an interactive shell sources
      // the file, never during provisioning.
      expect(setup).toContain(`'eval "$(mise activate bash)"' >> "\${HOME}/.bashrc"`)
      expect(setup).toContain(`--fixed-strings 'mise activate bash'`)
    })

    test('enables .ruby-version as an idiomatic version file and installs the 3.4 default', () => {
      expect(setup).toContain('mise settings add idiomatic_version_file_enable_tools ruby')
      expect(setup).toContain('mise use --global ruby@3.4')
    })

    test('runs after the node bundle and before the bun sentinel', () => {
      const nodeIndex = bundles.indexOf('run_bundle NODE')
      const rubyIndex = bundles.indexOf('run_bundle RUBY')
      const bunIndex = bundles.indexOf('run_bundle BUN')
      expect(nodeIndex).toBeGreaterThanOrEqual(0)
      expect(rubyIndex).toBeGreaterThan(nodeIndex)
      expect(bunIndex).toBeGreaterThan(rubyIndex)
    })

    test('mise joins the profile through the RUBY-gated union, never the always-on one', () => {
      expect(script).toContain('bundle_packages RUBY nixpkgs#mise')
      // mise behind the always-on union would install it on volumes
      // provisioned with the ruby bundle skipped.
      expect(alwaysOnPackages).not.toContain('nixpkgs#mise')
    })
  })

  // The node bundle's corepack step, run for real against a stand-in Node:
  // Node stopped distributing corepack at 25, so every Node from there on —
  // whichever line lts-latest resolves to — arrives without it, and
  // `corepack enable` against such a Node aborted the whole first boot with
  // exit 127. The
  // lifted setup_node runs under the bootstrap's own error semantics with
  // stub fnm, node, npm and corepack on PATH, each recording its
  // invocation; the npm stub lands a corepack stub the way npm lands the
  // package's bins into the Node installation's own. No network: the real
  // distributions are the Docker suite's user-install block's to prove.
  describe('node bundle', () => {
    const setup = liftHelper('setup_node')
    const logLine = liftHelper('_log')
    const bundles = liftHelper('install_bundles')

    // One stand-in Node per run: a bin directory whose PATH holds the stubs
    // (plus the system utilities the bundle calls, grep among them), a
    // fresh home for the .bashrc line, and the invocation log the stubs
    // append to. Ships corepack or not, as the Node distributions do.
    const runSetupNode = async (shipsCorepack: boolean) => {
      const dir = mkdtempSync(join(workDir, 'node-'))
      const bin = join(dir, 'bin')
      const home = join(dir, 'home')
      const log = join(dir, 'calls.log')
      const corepackStub = join(dir, 'corepack.stub')
      mkdirSync(bin)
      mkdirSync(home)
      writeFileSync(log, '')

      // Every stub records its invocation line, then plays its part.
      const stub = (path: string, name: string, body = '') => {
        writeFileSync(
          path,
          `#!/bin/bash\nset -euo pipefail\nprintf '${name} %s\\n' "$*" >> "\${NODE_STUB_LOG}"\n${body}\n`,
        )
        chmodSync(path, 0o755)
      }
      stub(
        join(bin, 'fnm'),
        'fnm',
        'if [[ $# -gt 0 && "$1" == "install" ]]; then echo "Installing Node v99.0.0 (x64)"; fi',
      )
      stub(join(bin, 'node'), 'node', 'echo v99.0.0')
      // npm install --global lands the package's bins in the Node
      // installation's bin: here, corepack, copied from its prepared stub.
      stub(
        join(bin, 'npm'),
        'npm',
        'if [[ $# -gt 0 && "$1" == "install" ]]; then cp --preserve=mode "$NODE_STUB_COREPACK" "$(dirname -- "$0")/corepack"; fi',
      )
      stub(corepackStub, 'corepack')
      if (shipsCorepack) stub(join(bin, 'corepack'), 'corepack')

      const path = join(dir, 'setup_node.sh')
      // The bootstrap's own _log and error semantics around the lifted
      // bundle step, run from the stand-in home as the script does.
      writeFileSync(path, `set -euo pipefail\n${logLine}\n${setup}\ncd "\${HOME}"\nsetup_node\n`)

      const proc = await $`bash ${path}`
        .env({ PATH: `${bin}:/usr/bin:/bin`, HOME: home, NODE_STUB_LOG: log, NODE_STUB_COREPACK: corepackStub })
        .nothrow()
        .quiet()
      return {
        exitCode: proc.exitCode,
        stderr: proc.stderr.toString(),
        calls: readFileSync(log, 'utf8')
          .split('\n')
          .filter((line) => line.startsWith('npm ') || line.startsWith('corepack ')),
      }
    }

    test('setup_node is found in the Bootstrap script', () => {
      expect(setup, 'setup_node not found in user-install.sh — renamed?').not.toBe('')
    })

    test('a Node that ships no corepack gets it installed into itself before enable and the global defaults', async () => {
      const { exitCode, stderr, calls } = await runSetupNode(false)
      expect(stderr).not.toContain('command not found')
      expect(exitCode).toBe(0)
      // The order is the contract: enable needs corepack in place, and
      // the global defaults need the enable.
      expect(calls).toEqual([
        'npm install --global corepack@latest',
        'corepack enable',
        'corepack install --global pnpm@latest yarn@latest',
      ])
    }, 30_000)

    test('a Node that still bundles corepack keeps it — nothing is installed over it', async () => {
      const { exitCode, calls } = await runSetupNode(true)
      expect(exitCode).toBe(0)
      expect(calls).toEqual(['corepack enable', 'corepack install --global pnpm@latest yarn@latest'])
    }, 30_000)

    test('runs after the opencode bundle and before the ruby bundle', () => {
      const opencodeIndex = bundles.indexOf('run_bundle OPENCODE')
      const nodeIndex = bundles.indexOf('run_bundle NODE')
      const rubyIndex = bundles.indexOf('run_bundle RUBY')
      expect(opencodeIndex).toBeGreaterThanOrEqual(0)
      expect(nodeIndex).toBeGreaterThan(opencodeIndex)
      expect(rubyIndex).toBeGreaterThan(nodeIndex)
    })
  })

  // The gate decides every bundle's participation; its contract mirrors the
  // entrypoint's global SKIP_USER_INSTALL kill-switch (exactly '1' skips,
  // anything else — '0', empty, unset — runs). DEMO is a throwaway bundle
  // name: the gate reads only its own SKIP_USER_INSTALL_<NAME> variable.
  describe('bundle gate', () => {
    const runGate = async (demoValue: string | undefined, extra: Record<string, string> = {}) => {
      const childEnv: Record<string, string | undefined> = { ...process.env, ...extra }
      if (demoValue === undefined) delete childEnv.SKIP_USER_INSTALL_DEMO
      else childEnv.SKIP_USER_INSTALL_DEMO = demoValue

      const proc = await $`bash ${gatePath} DEMO`.env(childEnv).nothrow().quiet()
      return proc.exitCode
    }

    test('is enabled when its skip variable is unset', async () => {
      expect(await runGate(undefined)).toBe(0)
    })

    test("treats every value other than exactly '1' as enabled", async () => {
      expect(await runGate('0')).toBe(0)
      expect(await runGate('')).toBe(0)
      expect(await runGate('true')).toBe(0)
    })

    test("skips only on exactly '1'", async () => {
      expect(await runGate('1')).toBe(1)
    })

    test('ignores another bundle’s skip variable', async () => {
      expect(await runGate(undefined, { SKIP_USER_INSTALL_OTHER: '1' })).toBe(0)
    })
  })

  // The profile step's purity contract: the enabled bundles' packages ride
  // one pure `nix profile add` union, and exactly one package — acli, unfree
  // in nixpkgs — lands through its own dedicated invocation carrying the
  // ADR 0003 escape hatch (NIXPKGS_ALLOW_UNFREE=1 plus --impure), because
  // those flags would taint the whole union. Textual like the curl-wrapper
  // checks: the script cannot be sourced without a home to provision.
  describe('unfree profile add', () => {
    const profileAdds = script
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .filter((line) => line.includes('nix profile add'))

    test('the profile step makes exactly two adds — the pure union and the dedicated acli one', () => {
      expect(profileAdds).toHaveLength(2)
    })

    test('the union add stays pure — no unfree escape hatch on it', () => {
      const unionAdd = profileAdds.find((line) => line.includes('packages[@]'))
      expect(unionAdd).toBeDefined()
      expect(unionAdd).not.toContain('--impure')
      expect(unionAdd).not.toContain('NIXPKGS_ALLOW_UNFREE')
    })

    test('acli rides the only impure add, and that add names nothing but acli', () => {
      const impureAdds = profileAdds.filter((line) => line.includes('--impure'))
      expect(impureAdds).toHaveLength(1)
      expect(impureAdds[0]).toContain('NIXPKGS_ALLOW_UNFREE=1')
      expect(impureAdds[0]).toContain('nixpkgs#acli')
      expect(impureAdds[0]).not.toContain('packages[@]')
    })

    test('acli never joins the union packages array', () => {
      // The array spans from its declaration to the pure add that installs
      // it — everything between is the union, so acli's absence there is
      // what keeps every union evaluation pure. The search for the add
      // starts at the declaration: earlier comments may name the command.
      const arrayStart = script.indexOf('local packages=()')
      const arrayEnd = script.indexOf('nix profile add', arrayStart)
      expect(arrayStart).toBeGreaterThanOrEqual(0)
      expect(arrayEnd).toBeGreaterThan(arrayStart)
      expect(script.slice(arrayStart, arrayEnd)).not.toContain('acli')
    })
  })

  describe('transient vendor errors', () => {
    test('a 503 is retried and the fetch still succeeds', async () => {
      const endpoint = vendorEndpoint(1, 503)
      try {
        const exitCode = await fetchThroughWrapper(endpoint.url)
        expect(endpoint.hits.count).toBe(2) // one 503 absorbed, one success
        expect(exitCode).toBe(0)
      } finally {
        endpoint.stop()
      }
    }, 30_000)

    test('a permanent 404 fails on the first attempt', async () => {
      const endpoint = vendorEndpoint(Number.POSITIVE_INFINITY, 404)
      try {
        const exitCode = await fetchThroughWrapper(endpoint.url)
        expect(endpoint.hits.count).toBe(1) // 404 is permanent: no retries
        expect(exitCode).toBe(22) // curl --fail's HTTP-error exit
      } finally {
        endpoint.stop()
      }
    })
  })

  // A GitHub profile may expose no public name or email; gh's `// empty`
  // jq collapses those to no output, and these helpers substitute what
  // always exists: the login for the name, the ID-based noreply address
  // for the email — the address commit verification can always map back
  // to the account (see ADR 0009).
  describe('identity fallbacks', () => {
    test('user.name keeps the profile name and falls back to the login', async () => {
      expect((await runHelper(['_identity_name', 'Jane Doe', 'jane'])).stdout).toBe('Jane Doe')
      expect((await runHelper(['_identity_name', '', 'jane'])).stdout).toBe('jane')
    })

    test('user.email keeps the public email and falls back to the noreply address', async () => {
      expect((await runHelper(['_identity_email', 'jane@example.com', '4242', 'jane'])).stdout).toBe('jane@example.com')
      expect((await runHelper(['_identity_email', '', '4242', 'jane'])).stdout).toBe(
        '4242+jane@users.noreply.github.com',
      )
    })
  })

  describe('git signing helpers', () => {
    test('the allowed_signers principal is the committer email, or the wildcard', async () => {
      expect((await runHelper(['_allowed_signers_principal', 'jane@example.com'])).stdout).toBe('jane@example.com')
      expect((await runHelper(['_allowed_signers_principal', ''])).stdout).toBe('*')
    })

    test('signing is on with a token unless the opt-out is exactly 1', async () => {
      expect((await runHelper(['_git_signing_enabled', 'gh_token_value', ''])).exitCode).toBe(0)
      expect((await runHelper(['_git_signing_enabled', 'gh_token_value', '0'])).exitCode).toBe(0)
      expect((await runHelper(['_git_signing_enabled', 'gh_token_value', 'yes'])).exitCode).toBe(0)
      expect((await runHelper(['_git_signing_enabled', 'gh_token_value', '1'])).exitCode).toBe(1)
    })

    test('without a token nothing enables signing', async () => {
      expect((await runHelper(['_git_signing_enabled', '', ''])).exitCode).toBe(1)
      expect((await runHelper(['_git_signing_enabled', '', '1'])).exitCode).toBe(1)
    })
  })
})
