/** One-shot, host-local Codex app-server authentication over private stdio. */
import { userInfo } from 'node:os'
import { delimiter, isAbsolute, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { finished } from 'node:stream/promises'
import { FiberState } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import { DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { BuiltinLlmFailureCode } from '@deepseek-ai/dsh-llm'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { SubprocessExecutableNotFoundError } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { deadline } from '@deepseek-ai/dsh-timeout'

/** The sole destination allowed to receive a bearer from Codex CLI. */
export const CODEX_CLI_BASE_URL = 'https://chatgpt.com/backend-api'

const RESPONSE_URL = `${CODEX_CLI_BASE_URL}/codex/responses`
const MAX_STDOUT_BYTES = 128 * 1024
const TERMINATION_GRACE_MS = 1_000
const DEADLINE_CODE = 'CODEX_CLI_AUTH_TIMEOUT'
const SIGN_IN = 'Run `codex login` with ChatGPT on the DSH host and retry.'

/** Only errors created here may cross the child-process boundary unchanged. */
class CodexCliError extends LlmError {
  override name = 'CodexCliError'

  constructor(message: string, code: BuiltinLlmFailureCode, readonly exitUnconfirmed = false) {
    super(`llm-pi-ai: ${message}`, code)
  }
}

function appServerFailed(): CodexCliError {
  return new CodexCliError('Codex CLI app-server authentication failed; check `codex login status` on the DSH host', 'AUTH')
}

function localProvidersRequired(): CodexCliError {
  return new CodexCliError('Codex CLI authentication requires the host-local filesystem and subprocess providers', 'INVALID_CONFIG')
}

function readerDisposed(): CodexCliError {
  return new CodexCliError('Codex CLI authentication is no longer available', 'REGISTRATION_DISPOSED')
}

/**
 * Send Codex CLI authentication only to the designated HTTPS inference endpoint.
 * @param input - the URL supplied by pi-ai's Codex Responses stream.
 * @param init - the authenticated inference request.
 * @returns the response without following redirects.
 */
export function fetchWithCodexCliAuth(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (input !== RESPONSE_URL) {
    return Promise.reject(new LlmError('llm-pi-ai: Codex CLI authentication requires the official Codex endpoint', 'INVALID_CONFIG'))
  }
  return fetch(input, { ...init, redirect: 'error' })
}

/** Identity used only to rule out a changed account before retrying an inference request. */
interface CodexIdentity {
  readonly account: string
  readonly user: string | undefined
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function tokenIdentity(token: string): CodexIdentity | undefined {
  const payload = /^[\w-]+\.([\w-]+)\.[\w-]+$/.exec(token)?.[1]
  if (payload === undefined) return undefined
  let data: unknown
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch (_invalidJwtPayload) {
    // JSON parser errors can quote credentials. Return only the failure class.
    return undefined
  }
  const claims = object(data)
  const auth = object(claims?.['https://api.openai.com/auth'])
  const account = auth?.chatgpt_account_id
  const user = auth?.chatgpt_user_id ?? claims?.sub
  if (typeof account !== 'string' || !/^[\w-]+$/.test(account)) return undefined
  return { account, user: typeof user === 'string' && user.length > 0 ? user : undefined }
}

function requireToken(token: unknown): { token: string; identity: CodexIdentity } {
  if (typeof token === 'string') {
    const identity = tokenIdentity(token)
    if (identity !== undefined) return { token, identity }
  }
  throw new CodexCliError(`Codex CLI returned an unusable ChatGPT access token. ${SIGN_IN}`, 'INVALID_CREDENTIAL')
}

/**
 * Read the routing account claim without passing the bearer to the inference SDK.
 * @param token - bearer from the trusted Codex CLI token reader.
 * @returns the header-safe ChatGPT account identifier; invalid tokens throw `INVALID_CREDENTIAL`.
 */
export function codexCliAccountId(token: string): string {
  return requireToken(token).identity.account
}

function parseToken(result: unknown): { token: string; identity: CodexIdentity } {
  const fields = object(result)
  if (fields === undefined || !Object.hasOwn(fields, 'authMethod')) {
    throw new CodexCliError('Codex CLI returned an incompatible authentication response; update Codex CLI', 'AUTH')
  }
  if (fields.authMethod !== 'chatgpt' || fields.authToken == null) {
    throw new CodexCliError(`no usable ChatGPT login from Codex CLI. ${SIGN_IN}`, 'MISSING_CREDENTIAL')
  }
  return requireToken(fields.authToken)
}

function assertSameIdentity(token: CodexIdentity, rejected: CodexIdentity | undefined): void {
  if (rejected === undefined || token.user === undefined || token.user !== rejected.user || token.account !== rejected.account) {
    throw new CodexCliError('could not confirm the same Codex CLI account for retry; check the CLI login and start a new request', 'AUTH')
  }
}

async function requestToken(child: SubprocessHandle, signal: AbortSignal, rejectedToken?: string): Promise<string> {
  const { stdin, stdout } = child
  if (stdin === undefined || stdout === undefined) {
    throw new CodexCliError('Codex CLI app-server could not open private stdio', 'AUTH')
  }
  const overflow = new AbortController()
  let bytes = 0
  const input = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.byteLength
      if (bytes > MAX_STDOUT_BYTES) {
        overflow.abort(new CodexCliError('Codex CLI authentication output exceeded its size limit', 'AUTH'))
        callback()
      } else callback(null, chunk)
    },
  })
  const requestSignal = AbortSignal.any([signal, overflow.signal])
  const rpc = new JsonRpcLineTransport(input, stdin)
  const auth = async (refreshToken: boolean) => parseToken(await rpc.request(
    'getAuthStatus', { includeToken: true, refreshToken }, requestSignal,
  ))
  try {
    rpc.start()
    stdout.pipe(input)
    await rpc.request('initialize', { clientInfo: { name: 'deepseek-harness', version: '1' } }, requestSignal)
    rpc.notify('initialized')
    const current = await auth(false)
    if (rejectedToken === undefined) return current.token
    const rejectedIdentity = tokenIdentity(rejectedToken)
    assertSameIdentity(current.identity, rejectedIdentity)
    if (current.token !== rejectedToken) return current.token
    const refreshed = await auth(true)
    assertSameIdentity(refreshed.identity, rejectedIdentity)
    if (refreshed.token === rejectedToken) {
      throw new CodexCliError(`Codex CLI did not replace the rejected access token. ${SIGN_IN}`, 'AUTH')
    }
    return refreshed.token
  } finally {
    rpc.close()
    stdout.unpipe(input)
    input.destroy()
  }
}

async function exchangeAndReap(child: SubprocessHandle, signal: AbortSignal, rejectedToken?: string): Promise<string> {
  const interrupted = new AbortController()
  const interrupt = (): void => { interrupted.abort(appServerFailed()) }
  const done = child.done.then(
    () => { interrupt(); return true },
    () => { interrupt(); return false },
  )
  const pipes = [child.stdin, child.stdout].filter(pipe => pipe !== undefined).map((pipe) => {
    // Keep the error observer through destruction, even if finished() has already settled.
    pipe.on('error', interrupt)
    const closed = finished(pipe, { cleanup: true }).catch(interrupt)
    return { pipe, closed }
  })
  let token: string
  try {
    token = await requestToken(child, AbortSignal.any([signal, interrupted.signal]), rejectedToken)
    signal.throwIfAborted()
  } finally {
    const termination = Promise.resolve().then(() => { child.terminate() })
    const rangeExit = Promise.resolve().then(() => child.waitForExit())
    const pipesClosed = pipes.map(async ({ pipe, closed }) => {
      pipe.destroy()
      await closed
      pipe.off('error', interrupt)
    })
    const [range, stopped, , ...closed] = await Promise.allSettled([rangeExit, termination, done, ...pipesClosed] as const)
    if (range.status === 'rejected' || !range.value || closed.some(pipe => pipe.status === 'rejected')) {
      throw new CodexCliError(
        'could not confirm Codex CLI app-server exit; stop it on the DSH host before reloading this provider', 'AUTH', true,
      )
    }
    if (stopped.status === 'rejected') throw appServerFailed()
  }
  if (!await done) throw appServerFailed()
  return token
}

function fullyQualified(path: string): boolean {
  if (!isAbsolute(path)) return false
  // On Windows, a path beginning with one slash still depends on the current drive.
  return process.platform !== 'win32' || /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path)
}

async function runCodexCli(ctx: Context, timeoutMs: number, rejectedToken?: string): Promise<string> {
  const launch = ctx.get(DSH_LAUNCH_ENVIRONMENT_KEY)
  if (launch === undefined) {
    throw new CodexCliError('Codex CLI authentication requires the DSH host launch environment', 'INVALID_CONFIG')
  }
  const inherited = (name: string): string | undefined => launch.getFrom(name, ['process'])?.value
  const homeName = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const PATH = (inherited('PATH') ?? '').split(delimiter).filter(fullyQualified).join(delimiter)
  const CODEX_HOME = inherited('CODEX_HOME')
  const command = process.platform === 'win32' ? 'codex.exe' : 'codex'
  const notInstalled = (): CodexCliError => new CodexCliError(
    `install ${command} on the DSH host's launch PATH to use Codex CLI authentication`, 'INVALID_CONFIG',
  )
  if (PATH === '') throw notInstalled()
  if (CODEX_HOME !== undefined && !fullyQualified(CODEX_HOME)) {
    throw new CodexCliError('set CODEX_HOME to an absolute path to use Codex CLI authentication', 'INVALID_CONFIG')
  }

  using limit = deadline(undefined, timeoutMs, DEADLINE_CODE)
  try {
    const home = inherited(homeName) ?? userInfo().homedir
    const hostPath = (path: string): boolean => {
      if (!fullyQualified(path)) return false
      const mapped = ctx.fs.processPathFromHostPath(path)
      return mapped === path || mapped === resolve(path)
    }
    if (!hostPath(home) || (CODEX_HOME !== undefined && !hostPath(CODEX_HOME))) throw localProvidersRequired()
    // Strip project-only values materialized into process.env. The subprocess
    // provider still owns the credential scrub and the trusted proxy overlay.
    const projectOnly = Object.keys(process.env).filter(name =>
      inherited(name) === undefined && launch.getFrom(name, ['project-env']) !== undefined)
    const env = { ...Object.fromEntries(projectOnly.map(name => [name, undefined])), PATH, [homeName]: home, CODEX_HOME }
    const subprocess = ctx.subprocess
    const argv0 = await subprocess.resolveExecutable(command, { PATH }, limit.signal)
    limit.signal.throwIfAborted()
    if (!hostPath(argv0)) throw localProvidersRequired()
    const child = subprocess.spawn({
      argv: [argv0, 'app-server', '--stdio'],
      cwd: home,
      env,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 0 } },
      graceMs: TERMINATION_GRACE_MS,
      signal: limit.signal,
    })
    return await exchangeAndReap(child, limit.signal, rejectedToken)
  } catch (error) {
    if (limit.signal.aborted && error === limit.signal.reason) {
      throw new CodexCliError(`Codex CLI authentication timed out after ${timeoutMs}ms; check the CLI login and retry`, 'AUTH')
    }
    if (error instanceof SubprocessExecutableNotFoundError) throw notInstalled()
    if (error instanceof CodexCliError) throw error
    // Child text can contain credentials, including in RPC, spawn, and pipe errors.
    throw appServerFailed()
  }
}

type TokenReader = (timeoutMs: number, signal: AbortSignal, rejectedToken?: string) => Promise<string>

interface QueuedRead {
  run(): Promise<void>
  reject(error: unknown): void
}

/**
 * Own a serialized queue of CLI auth exchanges. A cancelled queued read does
 * not start. A started read may rotate the grant, so caller cancellation and
 * dependency withdrawal wait for its independent deadline and process cleanup.
 * @param ctx - the Host plugin context owning the reader and its optional providers.
 * @returns a reader accepting the exchange timeout (not queue wait), caller signal, and optional rejected bearer.
 * A read without a rejected bearer returns the current one; a retry requires a different bearer for the same account.
 * Unconfirmed exit blocks subsequent reads until this plugin is reloaded.
 */
export function createCodexCliTokenReader(ctx: Context): TokenReader {
  let read: TokenReader | undefined
  let blocked: CodexCliError | undefined
  // Retain the provider generation during a started exchange without making it
  // a requirement for the adapter's routes that do not use the CLI.
  const worker = ctx.inject(['subprocess', 'fs'], (local) => {
    const waiting = new Set<QueuedRead>()
    let active: Promise<void> | undefined
    const accepting = (): boolean => ctx.fiber.state === FiberState.ACTIVE && local.fiber.state === FiberState.ACTIVE
    const rejectWaiting = (error: CodexCliError): void => {
      for (const pending of waiting) pending.reject(error)
      waiting.clear()
    }
    const startNext = (): void => {
      if (active !== undefined || blocked !== undefined || !accepting()) return
      const pending = waiting.values().next().value
      if (pending === undefined) return
      waiting.delete(pending)
      active = Promise.resolve().then(() => pending.run()).finally(() => {
        active = undefined
        startNext()
      })
    }
    local.effect(() => {
      read = (timeoutMs, signal, rejectedToken) => {
        if (!accepting()) return Promise.reject(readerDisposed())
        const result = Promise.withResolvers<string>()
        const onAbort = (): void => {
          waiting.delete(pending)
          pending.reject(signal.reason)
        }
        const pending: QueuedRead = {
          reject(error) {
            signal.removeEventListener('abort', onAbort)
            result.reject(error)
          },
          async run() {
            signal.removeEventListener('abort', onAbort)
            try {
              signal.throwIfAborted()
              if (!accepting()) throw readerDisposed()
              const token = await runCodexCli(local, timeoutMs, rejectedToken)
              signal.throwIfAborted()
              result.resolve(token)
            } catch (error) {
              result.reject(error)
              if (error instanceof CodexCliError && error.exitUnconfirmed) {
                blocked = error
                rejectWaiting(error)
                ctx.logger.error(error.message)
              }
            }
          },
        }
        signal.addEventListener('abort', onAbort, { once: true })
        waiting.add(pending)
        startNext()
        return result.promise
      }
      return async () => {
        read = undefined
        rejectWaiting(readerDisposed())
        await active
      }
    }, 'Codex CLI authentication queue')
  })
  return async (timeoutMs, signal, rejectedToken) => {
    signal.throwIfAborted()
    if (worker.state === FiberState.LOADING) {
      await worker.await()
      signal.throwIfAborted()
    }
    if (ctx.fiber.state !== FiberState.ACTIVE) throw readerDisposed()
    if (blocked !== undefined) throw blocked
    if (read === undefined) throw localProvidersRequired()
    return await read(timeoutMs, signal, rejectedToken)
  }
}
