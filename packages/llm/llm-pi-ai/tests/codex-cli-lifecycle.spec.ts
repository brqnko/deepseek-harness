/** Exercise auth ownership through Cordis and JSON-RPC without launching a CLI or reading credentials. */
import { tmpdir } from 'node:os'
import { delimiter, join, resolve, sep } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { LlmError, errorChain } from '@deepseek-ai/dsh-llm'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { expect, it, onTestFinished, vi } from 'vitest'
import { codexCliAccountId, createCodexCliTokenReader } from '../src/codex-cli-auth.ts'

const HOME = join(tmpdir(), 'codex-fixture-home')
const TIMEOUT_MS = 15_000
const SECRET = 'synthetic-secret-never-public'
const NO_CANCEL = AbortSignal.any([])

function token(signature: string, user = 'fixture-user'): string {
  const claims = Buffer.from(JSON.stringify({
    sub: user,
    'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' },
  })).toString('base64url')
  return `e30.${claims}.${signature}`
}

function tokenResult(token: string) {
  return { authMethod: 'chatgpt', authToken: token }
}

class AppServerFixture implements SubprocessHandle {
  readonly stdout = new PassThrough()
  readonly stderr = undefined
  readonly control = undefined
  readonly collected = {}
  readonly outcome = Promise.withResolvers<SubprocessOutcome>()
  readonly done = this.outcome.promise
  readonly range = Promise.withResolvers<boolean>()
  readonly rangeObserved = Promise.withResolvers<boolean>()
  readonly lookup = Promise.withResolvers<string>()
  readonly refresh = Promise.withResolvers<string>()
  readonly stdin = new Writable({
    write: (bytes: Buffer, _encoding, callback) => {
      const frame = JSON.parse(bytes.toString()) as { id?: string; method: string; params?: { refreshToken: boolean } }
      if (frame.id !== undefined) {
        if (frame.method === 'initialize') this.reply(frame.id, {})
        if (frame.method === 'getAuthStatus') {
          const target = frame.params?.refreshToken === true ? this.refresh : this.lookup
          target.resolve(frame.id)
        }
      }
      callback()
    },
  })
  stopRequested = false
  outputBytes = 0

  constructor(readonly spec: SubprocessSpawnSpec, private readonly holdExit: boolean) {}

  frame(id: string, result: unknown): string {
    return `${JSON.stringify({ id, result })}\n`
  }

  write(output: string): void {
    this.outputBytes += Buffer.byteLength(output)
    this.stdout.write(output)
  }

  reply(id: string, result: unknown): void {
    this.write(this.frame(id, result))
  }

  directExit(): void {
    this.outcome.resolve({ exitCode: null, signal: 'SIGTERM' })
  }

  terminate(): void {
    this.stopRequested = true
    if (!this.holdExit) {
      this.directExit()
      this.range.resolve(true)
    }
  }

  waitForExit(): Promise<boolean> {
    this.rangeObserved.resolve(true)
    return this.range.promise
  }

  release(): void {
    this.directExit()
    this.range.resolve(true)
    this.stdin.destroy()
    this.stdout.end()
  }
}

interface FixtureOptions {
  holdExit?: boolean
  processPath?: (path: string) => string | undefined
  executable?: string
  inherited?: Readonly<Record<string, string>>
  project?: Readonly<Record<string, string>>
  noLaunchSnapshot?: boolean
}

async function fixture(options: FixtureOptions = {}) {
  const ctx = new Context()
  const started = Promise.withResolvers<AppServerFixture>()
  const children: AppServerFixture[] = []
  const resolved = vi.fn<(command: string, env?: Readonly<Record<string, string>>) => Promise<string>>()
  resolved.mockImplementation((command, env) => {
    const path = env?.PATH
    if (path === undefined) throw new Error('expected an explicit lookup PATH in the fixture')
    return Promise.resolve(options.executable ?? join(path, command))
  })
  let providerStopped = false
  onTestFinished(async () => {
    for (const child of children) child.release()
    await ctx.fiber.dispose()
  })
  ctx.provide('fs', { processPathFromHostPath: options.processPath ?? ((path: string) => path) })
  if (options.noLaunchSnapshot !== true) {
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([
      { source: 'process', values: { HOME, USERPROFILE: HOME, PATH: `.${delimiter}${HOME}`, ...options.inherited } },
      { source: 'project-env', path: join(HOME, 'fixture.env'), values: options.project ?? {} },
    ]))
  }
  class Provider extends SubprocessRuntime {
    constructor(owner: Context) {
      super(owner)
      owner.effect(() => () => {
        providerStopped = true
        for (const child of children) child.terminate()
      })
    }

    resolveExecutable(name: string, env?: Readonly<Record<string, string>>): Promise<string> {
      return resolved(name, env)
    }

    spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
      const child = new AppServerFixture(spec, options.holdExit === true)
      children.push(child)
      started.resolve(child)
      return child
    }

    terminalEnvironment(): never { throw new Error('not a terminal fixture') }
    spawnTerminal(): never { throw new Error('not a terminal fixture') }
  }
  const provider = await ctx.plugin(Provider)
  const reader = Promise.withResolvers<ReturnType<typeof createCodexCliTokenReader>>()
  const owner = await ctx.plugin((owner) => { reader.resolve(createCodexCliTokenReader(owner)) })
  return {
    read: await reader.promise, started: started.promise, children, resolved, ctx, owner, provider,
    providerStopped: () => providerStopped,
  }
}

it('waits for a newly mounted dependency when a read starts immediately', async () => {
  const { ctx, started } = await fixture()
  const result = createCodexCliTokenReader(ctx)(TIMEOUT_MS, NO_CANCEL)
  const child = await started
  child.reply(await child.lookup.promise, tokenResult(token('current')))
  await expect(result).resolves.toBe(token('current'))
})

it('drops a queued cancellation but lets an admitted refresh finish before reporting its caller cancellation', async () => {
  const { read, started, children } = await fixture()
  const active = new AbortController()
  const result = read(TIMEOUT_MS, active.signal, token('old'))
  const child = await started
  child.reply(await child.lookup.promise, tokenResult(token('old')))
  const refreshId = await child.refresh.promise

  const queued = new AbortController()
  const queuedResult = read(TIMEOUT_MS, queued.signal)
  const queuedReason = new DOMException('queued cancellation', 'AbortError')
  queued.abort(queuedReason)
  await expect(queuedResult).rejects.toBe(queuedReason)
  expect(children).toEqual([child])

  const activeReason = new DOMException('active cancellation', 'AbortError')
  active.abort(activeReason)
  expect(child.spec.signal?.aborted).toBe(false)
  expect(child.stopRequested).toBe(false)
  child.reply(refreshId, tokenResult(token('fresh')))
  await expect(result).rejects.toBe(activeReason)
  expect(child.stdin.closed).toBe(true)
  expect(child.stdout.closed).toBe(true)
  expect(child.stdin.listenerCount('error')).toBe(0)
  expect(child.stdout.listenerCount('error')).toBe(0)
})

it.each(['owner', 'provider', 'root'] as const)('drains a refresh and its managed range when the %s unloads', async (target) => {
  const { read, started, children, ctx, owner, provider, providerStopped } = await fixture({ holdExit: true })
  const result = read(TIMEOUT_MS, NO_CANCEL, token('old'))
  const child = await started
  child.reply(await child.lookup.promise, tokenResult(token('old')))
  const refreshId = await child.refresh.promise
  const queued = read(TIMEOUT_MS, NO_CANCEL)
  let disposed = false
  const fiber = { provider, owner, root: ctx.fiber }[target]
  const disposal = fiber.dispose().then(() => { disposed = true })
  await expect(queued).rejects.toMatchObject({ code: 'REGISTRATION_DISPOSED' })
  await expect(read(TIMEOUT_MS, NO_CANCEL)).rejects.toBeInstanceOf(LlmError)
  expect(providerStopped()).toBe(false)
  expect(child.stopRequested).toBe(false)

  child.reply(refreshId, tokenResult(token('fresh')))
  await child.rangeObserved.promise
  child.directExit()
  expect(disposed).toBe(false)
  expect(children).toEqual([child])
  child.range.resolve(true)
  await expect(result).resolves.toBe(token('fresh'))
  await disposal
  expect(disposed).toBe(true)
  expect(providerStopped()).toBe(target !== 'owner')
})

it('does not leak a secret in RPC errors, even as a nested cause', async () => {
  const { read, started } = await fixture()
  const result = read(TIMEOUT_MS, NO_CANCEL)
  const child = await started
  const id = await child.lookup.promise
  child.write(`${JSON.stringify({ id, error: { code: -32000, message: SECRET, data: { token: SECRET } } })}\n`)
  await expect(result).rejects.toMatchObject({ code: 'AUTH' })
  const failure = await result.catch((error: unknown) => error)
  expect(failure).not.toHaveProperty('cause')
  expect(errorChain(failure)).not.toContain(SECRET)
  expect(child.stopRequested).toBe(true)
})

it('settles a process failure before the deadline even when stdout stays open', async () => {
  const { read, started } = await fixture()
  const result = read(TIMEOUT_MS, NO_CANCEL)
  const child = await started
  await child.lookup.promise
  child.outcome.reject(new LlmError(SECRET, 'AUTH', { cause: new Error(SECRET) }))
  await expect(result).rejects.toMatchObject({ code: 'AUTH' })
  const failure = await result.catch((error: unknown) => error)
  expect(failure).not.toHaveProperty('cause')
  expect(errorChain(failure)).not.toContain(SECRET)
  expect(child.stdout.closed).toBe(true)
})

it('refuses to reuse a rejected bearer when Codex returns it again after refresh', async () => {
  const { read, started } = await fixture()
  const current = token('rejected')
  const result = read(TIMEOUT_MS, NO_CANCEL, current)
  const failure = expect(result).rejects.toThrow('did not replace the rejected access token')
  const child = await started
  child.reply(await child.lookup.promise, tokenResult(current))
  child.reply(await child.refresh.promise, tokenResult(current))
  await failure
  expect(child.stdout.closed).toBe(true)
})

it('withholds the bearer when the child fails after returning it', async () => {
  const { read, started } = await fixture({ holdExit: true })
  const result = read(TIMEOUT_MS, NO_CANCEL)
  const failure = expect(result).rejects.toMatchObject({ code: 'AUTH' })
  const child = await started
  child.reply(await child.lookup.promise, tokenResult(token('current')))
  await child.rangeObserved.promise
  child.outcome.reject(new Error(SECRET))
  child.range.resolve(true)
  await failure
  expect(errorChain(await result.catch((error: unknown) => error))).not.toContain(SECRET)
  expect(child.stdout.closed).toBe(true)
})

it.each(['stdin', 'stdout'] as const)('contains errors on the private %s pipe', async (stream) => {
  const { read, started } = await fixture()
  const result = read(TIMEOUT_MS, NO_CANCEL)
  const child = await started
  await child.lookup.promise
  child[stream].destroy(new Error(SECRET))
  await expect(result).rejects.toMatchObject({ code: 'AUTH' })
  expect(errorChain(await result.catch((error: unknown) => error))).not.toContain(SECRET)
  expect(child.stdin.closed).toBe(true)
  expect(child.stdout.closed).toBe(true)
})

it('keeps the reader unavailable after managed exit becomes unobservable', async () => {
  const { read, started, children } = await fixture({ holdExit: true })
  const result = read(TIMEOUT_MS, NO_CANCEL)
  const child = await started
  child.reply(await child.lookup.promise, tokenResult(token('current')))
  await child.rangeObserved.promise
  const queued = read(TIMEOUT_MS, NO_CANCEL)
  const observed = Promise.allSettled([result, queued])
  child.range.reject(new Error(SECRET))
  child.directExit()
  const settled = await observed
  settled.push(...await Promise.allSettled([read(TIMEOUT_MS, NO_CANCEL)]))
  for (const settlement of settled) {
    if (settlement.status !== 'rejected') throw new Error('expected Codex auth to remain blocked')
    const failure: unknown = settlement.reason
    expect(failure).toMatchObject({ code: 'AUTH' })
    expect(errorChain(failure)).toContain('could not confirm')
    expect(errorChain(failure)).not.toContain(SECRET)
  }
  expect(children).toEqual([child])
})

it('terminates the stalled app-server on its own deadline and joins its exit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const { read, started } = await fixture()
  const result = read(50, NO_CANCEL)
  const expected = expect(result).rejects.toThrow('timed out after 50ms')
  const child = await started
  await child.lookup.promise
  await vi.advanceTimersByTimeAsync(50)
  await expected
  await expect(result).rejects.toMatchObject({ code: 'AUTH' })
  expect(child.stopRequested).toBe(true)
  expect(child.stdout.closed).toBe(true)
})

it.each([0, 1])('applies the complete stdout byte cap with %i byte over the bound', async (excess) => {
  const { read, started } = await fixture()
  const result = read(TIMEOUT_MS, NO_CANCEL)
  const child = await started
  const id = await child.lookup.promise
  const reply = child.frame(id, tokenResult(token('current')))
  const padBytes = 128 * 1024 + excess - child.outputBytes - Buffer.byteLength(reply) - 1
  const pad = '界'.repeat(Math.floor(padBytes / 3)) + ' '.repeat(padBytes % 3)
  child.write(`${pad}\n${reply}`)
  if (excess === 0) await expect(result).resolves.toBe(token('current'))
  else await expect(result).rejects.toThrow('size limit')
  expect(child.stdout.closed).toBe(true)
})

it('uses a host launch path and removes materialized project values from the child environment', async () => {
  vi.stubEnv('CODEX_INTERNAL_ORIGINATOR_OVERRIDE', 'fixture-project-value')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const { read, started, resolved } = await fixture({
    project: { CODEX_HOME: join(HOME, 'project-home'), CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'fixture-project-value' },
  })
  const result = read(TIMEOUT_MS, NO_CANCEL)
  const child = await started
  const command = process.platform === 'win32' ? 'codex.exe' : 'codex'
  expect(resolved).toHaveBeenCalledWith(command, { PATH: HOME })
  expect(child.spec).toMatchObject({
    cwd: HOME,
    argv: [join(HOME, command), 'app-server', '--stdio'],
    env: { PATH: HOME, CODEX_HOME: undefined, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: undefined },
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 0 } },
  })
  child.reply(await child.lookup.promise, tokenResult(token('current')))
  await expect(result).resolves.toBe(token('current'))
})

it('accepts fully qualified host home paths that the filesystem normalizes', async () => {
  const home = `${HOME}${sep}`
  const codexHome = `${join(HOME, 'cli')}${sep}`
  const { read, started } = await fixture({
    inherited: { HOME: home, USERPROFILE: home, CODEX_HOME: codexHome },
    processPath: path => resolve(path),
  })
  const result = read(TIMEOUT_MS, NO_CANCEL)
  const child = await Promise.race([started, result.then(() => { throw new Error('expected a CLI launch') })])
  expect(child.spec).toMatchObject({ cwd: home, env: { CODEX_HOME: codexHome } })
  child.reply(await child.lookup.promise, tokenResult(token('current')))
  await expect(result).resolves.toBe(token('current'))
})

it.each<FixtureOptions>([
  { processPath: () => undefined },
  { executable: 'relative-codex' },
  { inherited: { CODEX_HOME: 'relative-home' } },
  { inherited: { PATH: '.' } },
  { noLaunchSnapshot: true },
])('rejects an untrusted or unavailable launch before spawning', async (options) => {
  const { read, children } = await fixture(options)
  await expect(read(TIMEOUT_MS, NO_CANCEL)).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
  expect(children).toEqual([])
})

it('rejects malformed bearer claims without publishing token data', () => {
  const invalidJson = Buffer.from(SECRET).toString('base64url')
  expect(() => codexCliAccountId(`e30.${invalidJson}.signature`)).toThrow(expect.objectContaining({
    code: 'INVALID_CREDENTIAL',
  }))
  expect(codexCliAccountId(token('current'))).toBe('fixture-account')
})
