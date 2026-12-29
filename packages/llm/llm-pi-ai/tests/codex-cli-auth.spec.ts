/** Exercise the Loader-mounted Codex route without touching a real CLI login or making a model request. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { zstdDecompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { stringifyEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SubprocessExecutableNotFoundError, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { expect, it, onTestFinished, vi } from 'vitest'
import { PiAiAdapter } from '../src/adapter.ts'
import { recordKeyFor } from '../src/auth.ts'
import { fetchWithCodexCliAuth } from '../src/codex-cli-auth.ts'
import { resolveProfiles } from '../src/config.ts'
import { assemble } from './assemble.ts'
import { memoryAuth } from './auth-double.ts'
import { composeProfile } from './composition.ts'

const PROVIDER = 'openai-codex'
const MODEL = 'gpt-6.2-sol'
const RECORD = recordKeyFor(PROVIDER)
const USER = createUserMessage({ content: [{ type: 'text', text: 'ping' }], source: { kind: 'user' } })

function token(signature: string, account = 'test-account', user = 'test-user'): string {
  const claims = { sub: user, 'https://api.openai.com/auth': { chatgpt_account_id: account } }
  return `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`
}

function authReply(signature: string, account?: string, user?: string) {
  return { authMethod: 'chatgpt', authToken: token(signature, account, user), requiresOpenaiAuth: true }
}

interface AuthRequest {
  method: string
  id?: string
  params?: { includeToken?: boolean; refreshToken?: boolean }
}

class CliFixture extends SubprocessRuntime {
  readonly specs: SubprocessSpawnSpec[] = []
  readonly commands: string[] = []
  readonly methods: string[] = []
  readonly refresh: boolean[] = []
  readonly closes: Promise<undefined>[] = []
  missing = false

  constructor(ctx: Context, private readonly replies: unknown[]) { super(ctx) }

  override async resolveExecutable(name: string, env?: Readonly<Record<string, string>>): Promise<string> {
    this.commands.push(name)
    if (this.missing) throw new SubprocessExecutableNotFoundError('missing fixture')
    const directory = env?.PATH
    if (directory === undefined) throw new Error('fixture requires an explicit launch PATH')
    return join(directory, name)
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.specs.push(spec)
    const stdout = new PassThrough()
    const finished = Promise.withResolvers<SubprocessOutcome>()
    const closed = Promise.withResolvers<undefined>()
    this.closes.push(closed.promise)
    stdout.once('close', () => { closed.resolve(undefined) })
    const stdin = new Writable({
      write: (bytes: Buffer, _encoding, callback) => {
        const frame = JSON.parse(bytes.toString()) as AuthRequest
        this.methods.push(frame.method)
        if (frame.id !== undefined) {
          if (frame.method === 'getAuthStatus') {
            expect(frame.params?.includeToken).toBe(true)
            this.refresh.push(frame.params?.refreshToken === true)
            // An absent reply simulates a child blocked before it responds.
            if (this.replies.length > 0) stdout.write(`${JSON.stringify({ id: frame.id, result: this.replies.shift() })}\n`)
          } else {
            stdout.write(`${JSON.stringify({ id: frame.id, result: {} })}\n`)
          }
        }
        callback()
      },
    })
    return {
      stdin, stdout, stderr: undefined, control: undefined, collected: {}, done: finished.promise,
      terminate() {
        stdin.destroy()
        stdout.destroy()
        finished.resolve({ exitCode: null, signal: 'SIGTERM' })
      },
      async waitForExit() { await closed.promise; return true },
    }
  }

  override terminalEnvironment(): never { throw new Error('unexpected terminal environment lookup') }
  override spawnTerminal(): never { throw new Error('unexpected terminal spawn') }
}

function cliProfile(codexCliAuth: boolean, model = MODEL) {
  const transport = codexCliAuth === false ? 'sse' : undefined
  return [{ id: 'llm-pi-ai', config: { providers: { [PROVIDER]: {
    codexCliAuth, ...transport === undefined ? {} : { transport }, models: [{ id: model }],
  } } } }]
}

const STORED = { kind: 'grant', payload: { type: 'oauth', access: token('dsh'), refresh: 'dsh-refresh', expires: 4_102_444_800_000 } } as const

async function setup(test: { onTestFinished(cleanup: () => Promise<void>): void }, replies: unknown[], model = MODEL) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-cli-auth-'))
  const ctx = new Context()
  test.onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      vi.unstubAllGlobals()
      await rm(root, { recursive: true, force: true })
    }
  })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LocalCredentialProvider, { path: join(root, 'credentials.yaml'), watch: false })
  ctx.provide('fs', { processPathFromHostPath: (path: string) => path })
  ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([
    { source: 'process', values: { HOME: root, USERPROFILE: root, PATH: `.${delimiter}${root}` } },
    { source: 'project-env', path: join(root, '.env'), values: { CODEX_HOME: join(root, 'untrusted') } },
  ]))
  const cli = new CliFixture(ctx, replies)
  await ctx.credentials.modifyRecord(RECORD, () => Promise.resolve(STORED))
  const profile = await composeProfile(ctx, root, { profile: cliProfile(true, model) })
  return { ctx, cli, profile }
}

function codexEvents(...frames: ReadonlyArray<Record<string, unknown>>): Response {
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function completedResponse(): Response {
  const item = { type: 'message', id: 'msg_codex', role: 'assistant', content: [{ type: 'output_text', text: 'pong', annotations: [] }] }
  return codexEvents(
    { type: 'response.created', response: { id: 'resp_codex' } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_codex', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1 } } },
  )
}

function inference(...replies: Array<() => Response>) {
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    expect(input).toBe('https://chatgpt.com/backend-api/codex/responses')
    expect(init?.method).toBe('POST')
    const reply = replies.shift()
    if (reply === undefined) throw new Error('unexpected network request')
    return Promise.resolve(reply())
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

function request(ctx: Context, signal?: AbortSignal) {
  return assemble(ctx, { provider: PROVIDER, model: MODEL, messages: [USER], ...signal === undefined ? {} : { signal } })
}

it('uses the Codex Persistent wire mode on entry and replay, independently of Max', async (test) => {
  const model = 'gpt-6.3-astra'
  const { ctx } = await setup(test, Array.from({ length: 6 }, () => authReply('cli')), model)
  const fetch = inference(...Array.from({ length: 6 }, () => completedResponse))
  const info = await ctx.llm.resolveModelInfo(PROVIDER, model)
  expect(info.reasoning?.efforts.slice(-2)).toEqual([{ id: 'max', name: 'Max' }, { id: 'persistent', name: 'Persistent' }])
  const request = { provider: PROVIDER, model, messages: [USER] }
  const persistent = brandString<ReasoningEffortId>('persistent')
  const first = await assemble(ctx, { ...request, reasoningEffort: persistent })
  expect(first.finish).toEqual({ kind: 'stop' })
  const max = brandString<ReasoningEffortId>('max')
  const second = await assemble(ctx, { ...request, reasoningEffort: max })
  expect(second.finish).toEqual({ kind: 'stop' })
  const third = await assemble(ctx, { ...request, messages: [USER, second.message, USER], reasoningEffort: persistent })
  expect(third.finish).toEqual({ kind: 'stop' })
  const fourth = await assemble(ctx, { ...request, messages: [USER, first.message, USER], reasoningEffort: max })
  expect(fourth.finish).toEqual({ kind: 'stop' })
  const fifth = await assemble(ctx, {
    ...request, messages: [USER, first.message, USER, fourth.message, USER], reasoningEffort: persistent,
  })
  expect(fifth.finish).toEqual({ kind: 'stop' })
  const saved = JSON.parse(JSON.stringify(first.message)) as typeof first.message
  const nextTurn = await assemble(ctx, { ...request, messages: [USER, saved, USER], reasoningEffort: persistent })
  expect(nextTurn.finish).toEqual({ kind: 'stop' })
  const bodies = fetch.mock.calls.map(([, init]): unknown => {
    const body = init?.body
    if (typeof body === 'string') return JSON.parse(body)
    if (!(body instanceof Uint8Array)) throw new Error('expected a JSON or zstd Codex request')
    return JSON.parse(zstdDecompressSync(body).toString('utf8'))
  })
  expect(bodies[0]).toMatchObject({ model, reasoning: { effort: 'disabled' } })
  expect(JSON.stringify(bodies[0])).toContain('<persistent_mode>')
  expect(JSON.stringify(bodies[0])).toContain('The task deadline is ')
  expect(JSON.stringify(bodies[0])).toContain('<current_time_reminder>')
  expect(bodies[1]).toMatchObject({ model, reasoning: { effort: 'max' } })
  expect(JSON.stringify(bodies[1])).not.toContain('persistent_mode')
  expect(bodies[2]).toMatchObject({ model, reasoning: { effort: 'max' }, input: expect.arrayContaining([
    { type: 'configuration_update', reasoning: { effort: 'disabled' } },
  ]) })
  expect(bodies[3]).toMatchObject({ model, reasoning: { effort: 'disabled' }, input: expect.arrayContaining([
    { type: 'configuration_update', reasoning: { effort: 'max' } },
  ]) })
  expect(JSON.stringify(bodies[3])).toContain('no longer apply')
  expect(bodies[4]).toMatchObject({ model, reasoning: { effort: 'disabled' }, input: expect.arrayContaining([
    { type: 'configuration_update', reasoning: { effort: 'max' } },
    { type: 'configuration_update', reasoning: { effort: 'disabled' } },
  ]) })
  const continued = JSON.stringify(bodies[5])
  expect(continued.match(/<persistent_mode>/g)).toHaveLength(1)
  expect(continued.match(/The task deadline is /g)).toHaveLength(2)
  expect(continued).not.toContain('configuration_update')
  expect(JSON.stringify(bodies)).not.toContain('"effort":"persistent"')
})

it('uses the CLI bearer only when opted in and preserves the saved DSH login', async (test) => {
  const { ctx, cli, profile } = await setup(test, [authReply('cli')])
  const fetch = inference(completedResponse, completedResponse)
  const readSaved = vi.spyOn(ctx.credentials, 'readRecord')
  test.onTestFinished(() => { readSaved.mockRestore() })
  expect(await ctx.llm.listModels(PROVIDER)).toEqual([expect.objectContaining({ id: MODEL })])
  expect(cli.specs).toHaveLength(0)
  expect((await request(ctx)).message.content).toEqual([{ type: 'text', text: 'pong' }])
  expect(readSaved).not.toHaveBeenCalled()
  expect(cli.methods).toEqual(['initialize', 'initialized', 'getAuthStatus'])
  expect(cli.refresh).toEqual([false])
  expect(cli.specs[0]).toMatchObject({ argv: [expect.any(String), 'app-server', '--stdio'], env: { CODEX_HOME: undefined } })
  await Promise.all(cli.closes)
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(`Bearer ${token('cli')}`)
  expect(fetch.mock.calls[0]?.[1]?.redirect).toBe('error')
  expect(await ctx.credentials.readRecord(RECORD)).toEqual(STORED)

  await writeFile(profile.patchPath, stringifyEntryYaml(cliProfile(false)))
  await profile.reload()
  expect((await request(ctx)).message.content).toEqual([{ type: 'text', text: 'pong' }])
  expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get('authorization')).toBe(`Bearer ${token('dsh')}`)
  expect(cli.specs).toHaveLength(1)
  expect(await ctx.credentials.readRecord(RECORD)).toEqual(STORED)
})

it('sends a base64url bearer unchanged and prevents header contributions from overriding the destination or account', async (test) => {
  const reply = authReply('cli', 'fixture-account', 'fixture-user???')
  expect(reply.authToken.split('.')[1]).toMatch(/[-_]/)
  const { ctx } = await setup(test, [reply])
  ctx.on('llm-pi-ai/request-headers', (_request, headers, next) => {
    expect(headers.get('authorization')).toBeNull()
    headers.set('Host', 'fixture.invalid')
    headers.set('Authorization', 'fixture')
    headers.set('ChatGPT-Account-Id', 'fixture')
    return next()
  })
  const fetch = inference(completedResponse)
  expect((await request(ctx)).finish).toEqual({ kind: 'stop' })
  const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers)
  expect(headers.get('host')).toBeNull()
  expect(headers.get('authorization')).toBe(`Bearer ${reply.authToken}`)
  expect(headers.get('chatgpt-account-id')).toBe('fixture-account')
})

it('asks Codex to refresh a rejected bearer once, then uses the new bearer', async (test) => {
  const { ctx, cli } = await setup(test, [authReply('old'), authReply('old'), authReply('fresh')])
  const fetch = inference(() => new Response('invalidated oauth token; check the network', { status: 401 }), completedResponse)
  expect((await request(ctx)).finish).toEqual({ kind: 'stop' })
  expect(cli.refresh).toEqual([false, false, true])
  expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))).toEqual([
    `Bearer ${token('old')}`, `Bearer ${token('fresh')}`,
  ])
  expect(await ctx.credentials.readRecord(RECORD)).toEqual(STORED)
})

it('reports an actionable, redacted failure after one rejected retry', async (test) => {
  const old = authReply('old')
  const fresh = authReply('fresh')
  const { ctx, cli } = await setup(test, [old, old, fresh])
  const rejected = () => new Response(`bad sign-in: ${old.authToken}`, {
    status: 401, headers: { 'x-request-id': fresh.authToken },
  })
  const fetch = inference(rejected, rejected)
  const { finish } = await request(ctx)
  expect(finish).toMatchObject({ kind: 'error', failure: { code: 'AUTH', status: 401, message: expect.stringContaining('codex login') } })
  expect(JSON.stringify(finish)).not.toContain(old.authToken)
  expect(JSON.stringify(finish)).not.toContain(fresh.authToken)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(cli.refresh).toEqual([false, false, true])
  expect(await ctx.credentials.readRecord(RECORD)).toEqual(STORED)
})

it('reports a redacted account permission error without retrying HTTP 403', async (test) => {
  const reply = authReply('cli')
  const { ctx, cli } = await setup(test, [reply])
  const fetch = inference(() => new Response(`fixture permission denied: ${reply.authToken}`, { status: 403 }))
  const { finish } = await request(ctx)
  expect(finish).toMatchObject({ kind: 'error', failure: { code: 'AUTH', status: 403, message: expect.stringContaining('account') } })
  expect(JSON.stringify(finish)).not.toContain('fixture permission denied')
  expect(JSON.stringify(finish)).not.toContain(reply.authToken)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(cli.refresh).toEqual([false])
})

it('does not resend a streamed response when its SSE error mentions 401', async (test) => {
  const reply = authReply('cli')
  const { ctx, cli } = await setup(test, [reply])
  const item = { type: 'message', id: 'msg_codex', role: 'assistant', content: [{ type: 'output_text', text: 'partial', annotations: [] }] }
  const fetch = inference(() => codexEvents(
    { type: 'response.created', response: { id: 'resp_codex' } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'error', message: `401 fixture stream rejected bearer ${reply.authToken}` },
  ))
  const chunks: StreamChunk[] = []
  for await (const chunk of ctx.llm.stream({ provider: PROVIDER, model: MODEL, messages: [USER] })) chunks.push(chunk)
  expect(chunks).toContainEqual({ type: 'block-end', index: 0, block: { type: 'text', text: 'partial' } })
  expect(chunks.at(-1)).toMatchObject({
    type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: expect.stringContaining('codex login') } },
  })
  expect(JSON.stringify(chunks)).not.toContain('fixture stream rejected')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(cli.refresh).toEqual([false])
})

it('redacts the old and new bearer from a non-authentication failure after refresh', async (test) => {
  const old = authReply('old')
  const fresh = authReply('fresh')
  const { ctx, cli } = await setup(test, [old, fresh])
  const fetch = inference(
    () => new Response('', { status: 401 }),
    () => new Response(`fixture diagnostic: ${old.authToken} then ${fresh.authToken}`, {
      status: 500, headers: { 'x-request-id': fresh.authToken },
    }),
  )
  const { finish } = await request(ctx)
  expect(finish).toMatchObject({ kind: 'error', failure: { code: 'SERVER', status: 500 } })
  expect(JSON.stringify(finish)).not.toContain(old.authToken)
  expect(JSON.stringify(finish)).not.toContain(fresh.authToken)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(cli.refresh).toEqual([false, false])
})

it('does not resend the request if Codex switched accounts', async (test) => {
  const { ctx, cli } = await setup(test, [authReply('old'), authReply('other', 'other-account')])
  const fetch = inference(() => new Response('', { status: 401 }))
  expect((await request(ctx)).finish).toMatchObject({ kind: 'error', failure: { code: 'AUTH', message: expect.stringContaining('same Codex CLI account') } })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(cli.refresh).toEqual([false, false])
})

for (const [response, code, message] of [
  [{ authMethod: null, authToken: null }, 'MISSING_CREDENTIAL', 'codex login'],
  [{ authMethod: 'apiKey', authToken: 'test-api-key' }, 'MISSING_CREDENTIAL', 'codex login'],
  [{ authMethod: 'chatgpt', authToken: 'malformed-secret' }, 'INVALID_CREDENTIAL', 'unusable ChatGPT access token'],
  [{ value: 'untrusted-response' }, 'AUTH', 'incompatible authentication response'],
] as const) {
  it(`fails without falling back when Codex reports ${message} (${Object.values(response)[0]})`, async (test) => {
    const { ctx } = await setup(test, [response])
    const fetch = inference()
    const { finish } = await request(ctx)
    expect(finish).toMatchObject({ kind: 'error', failure: { code, message: expect.stringContaining(message) } })
    expect(JSON.stringify(finish)).not.toContain('malformed-secret')
    expect(fetch).not.toHaveBeenCalled()
    expect(await ctx.credentials.readRecord(RECORD)).toEqual(STORED)
  })
}

it('reports a missing CLI and keeps model listing available', async (test) => {
  const { ctx, cli } = await setup(test, [])
  cli.missing = true
  expect((await request(ctx)).finish).toMatchObject({ kind: 'error', failure: { code: 'INVALID_CONFIG', message: expect.stringContaining('launch PATH') } })
  expect(await ctx.llm.listModels(PROVIDER)).toHaveLength(1)
  expect(cli.specs).toHaveLength(0)
})

it('does not let a peak destination override its selected CLI login', async (test) => {
  const ctx = new Context()
  test.onTestFinished(async () => {
    try { await ctx.fiber.dispose() }
    finally { vi.unstubAllGlobals() }
  })
  const fetch = inference()
  await ctx.plugin(LlmRuntime)
  const model = 'deepseek-v4.1-flash:1017'
  const profiles = resolveProfiles({
    'ollama-cloud': { models: [{ id: model, peak: [{ provider: PROVIDER, model: MODEL, apiKeyEnv: 'FIXTURE_KEY' }] }] },
    [PROVIDER]: { codexCliAuth: true },
  })
  const resolveApiKey = vi.fn(() => Promise.resolve('fixture-key'))
  const readCodexCliToken = vi.fn(() => Promise.resolve(token('cli')))
  ctx.llm.registerAdapter([...profiles.keys()], new PiAiAdapter({
    profiles: () => profiles, resolveApiKey, readCodexCliToken, auth: memoryAuth(),
    now: () => Date.UTC(2026, 0, 1, 12), // Start of the bundled Ollama Cloud peak window.
  }))
  const { finish } = await assemble(ctx, { provider: 'ollama-cloud', model, messages: [USER] })
  expect(finish).toMatchObject({
    kind: 'error', failure: { code: 'INVALID_CONFIG', message: expect.stringContaining('remove apiKeyEnv') },
  })
  expect(resolveApiKey).not.toHaveBeenCalled()
  expect(readCodexCliToken).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  'https://example.test/responses', 'http://chatgpt.com/backend-api/codex/responses', 'https://chatgpt.com/backend-api/models',
])('never hands the bearer to %s', async (destination) => {
  onTestFinished(() => { vi.unstubAllGlobals() })
  const fetch = inference()
  await expect(fetchWithCodexCliAuth(destination, { headers: { authorization: `Bearer ${token('cli')}` } }))
    .rejects.toMatchObject({ code: 'INVALID_CONFIG' })
  expect(fetch).not.toHaveBeenCalled()
})
