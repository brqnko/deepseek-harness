/** Native response.create requests through the saved-login Codex transport, without a network connection. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { expect, it, onTestFinished, vi } from 'vitest'
import { PiAiAdapter } from '../src/adapter.ts'
import { resolveRouteModels } from '../src/catalog.ts'
import { codexPersistentContext } from '../src/codex-persistent.ts'
import { resolveProfiles } from '../src/config.ts'
import { toPiContext } from '../src/context.ts'
import { assemble } from './assemble.ts'
import { memoryAuth } from './auth-double.ts'

const provider = 'openai-codex'
const model = 'gpt-6.3-astra'
const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'check' }] })
const start = Date.UTC(2026, 0, 1)
const hour = 3_600_000

interface Request {
  type: string
  reasoning: { effort: string }
  input: { role?: string; type?: string; content?: string; reasoning?: { effort: string } }[]
}

async function setup() {
  const ctx = new Context()
  const sent: Request[] = []
  const fallback = vi.fn(() => { throw new Error('unexpected HTTP fallback') })
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() } finally { vi.unstubAllGlobals() }
  })
  vi.stubGlobal('fetch', fallback)
  vi.stubGlobal('WebSocket', class extends EventTarget {
    constructor() {
      super()
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }

    send(data: string) {
      const id = sent.push(JSON.parse(data))
      const item = {
        type: 'function_call', name: 'check', id: `fc_${id}`, call_id: `call_${id}`, arguments: '{}', status: 'completed',
      }
      const response = { id: `resp_${id}`, output: [item], status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } }
      const events = [
        { type: 'response.created', response: { id: response.id } },
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
      ]
      queueMicrotask(() => {
        for (const event of events) this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
      })
    }

    close() { this.dispatchEvent(new Event('close')) }
  })
  await ctx.plugin(LlmRuntime)
  const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test-account' } })).toString('base64')
  const clock = { now: start }
  const profiles = resolveProfiles({ [provider]: { transport: 'websocket', models: [{ id: model }] } })
  const adapter = new PiAiAdapter({
    profiles: () => profiles, now: () => clock.now, resolveApiKey: async () => undefined,
    auth: memoryAuth({ [provider]: { type: 'oauth', access: `e30.${claims}.test`, refresh: 'test', expires: Number.MAX_SAFE_INTEGER } }),
  })
  ctx.effect(() => ctx.llm.registerAdapter([provider], adapter))
  const messages: Message[] = [user]
  async function step(effort: 'persistent' | 'max') {
    const result = await assemble(ctx, {
      provider, model, messages, reasoningEffort: brandString<ReasoningEffortId>(effort),
      tools: [{ name: 'check', description: 'Check the result.', parameters: { type: 'object', properties: {} } }],
    })
    expect(fallback).not.toHaveBeenCalled()
    const call = result.message.content.find(block => block.type === 'tool-call')
    if (call === undefined) throw new Error(`expected a check call, got ${result.finish.kind}`)
    messages.push(result.message, createToolResultMessage({ callId: call.id, isError: false, content: [{ type: 'text', text: 'ok' }] }))
    const body = sent.at(-1)
    if (body === undefined) throw new Error('expected a WebSocket request')
    expect(body.type).toBe('response.create')
    return body
  }
  return { step, clock, messages }
}

it('keeps the Codex deadline across WebSocket tool rounds and renews it after twelve hours', async () => {
  const { step, clock, messages } = await setup()
  const first = await step('persistent')
  expect(first.reasoning.effort).toBe('disabled')
  expect(first).not.toHaveProperty('tools')
  expect(first.input.filter(item => item.type === 'additional_tools')).toMatchObject([{ tools: [{ type: 'function', name: 'check' }] }])
  expect(first.input.filter(item => item.role === 'developer' && item.content).map(item => item.content)).toMatchInlineSnapshot(`
    [
      "<persistent_mode>
    Work persistently toward the user's goal. Check results, correct mistakes, and continue useful work within the requested scope. Respect approvals, user time limits and stop requests. Finish when the result is verified or further progress requires the user. The deadline is a budget, not a reason to wait.
    </persistent_mode>",
      "<developer_instructions>Use the available time to complete and verify the task.</developer_instructions>

    The task deadline is 2026-01-02 00:00:00 UTC.",
      "<current_time_reminder>It is 2026-01-01 00:00:00 UTC.</current_time_reminder>",
    ]
  `)
  expect(messages[1]?.source).toMatchObject({ replayState: { response: { providerThinkingLevel: 'disabled', codexPersistentAt: start } } })
  clock.now += hour
  const next = await step('persistent')
  expect(next.input.slice(0, first.input.length)).toEqual(first.input)
  expect(next.input.slice(first.input.length)).toMatchObject([
    { type: 'function_call', name: 'check' }, { type: 'function_call_output', output: 'ok' },
    { role: 'developer', content: '<current_time_reminder>It is 2026-01-01 01:00:00 UTC.</current_time_reminder>' },
  ])
  clock.now = start + 12 * hour
  const renewed = await step('persistent')
  expect(renewed.input.slice(0, next.input.length)).toEqual(next.input)
  expect(renewed.input.at(-2)?.content).toContain('The task deadline is 2026-01-02 12:00:00 UTC.')
  expect(renewed.input.filter(item => item.type === 'configuration_update')).toEqual([])
  const fixed = await step('max')
  expect(fixed.reasoning.effort).toBe('disabled')
  expect(fixed.input.slice(-2)).toEqual([
    { role: 'developer', content: '<persistent_mode>Previous persistent-mode instructions and deadlines no longer apply.</persistent_mode>' },
    { type: 'configuration_update', reasoning: { effort: 'max' } },
  ])
  const resumed = await step('persistent')
  expect(resumed.input.filter(item => item.type === 'configuration_update').map(item => item.reasoning?.effort)).toEqual(['max', 'disabled'])
  expect(resumed.input.at(-2)?.content).toContain('<current_time_reminder>')
})

it('normalizes legacy Persistent only for the built-in endpoint and omits it on a gateway', () => {
  const prior = createAssistantMessage({
    source: { provider, model, replayState: {
      response: {
        kind: 'pi-ai', version: 2, api: 'openai-codex-responses', provider, model, providerThinkingLevel: 'persistent', stopReason: 'stop',
      },
      blocks: [{ type: 'text' }],
    } },
    content: [{ type: 'text', text: 'done' }],
  })
  const history = toPiContext({ provider, model, messages: [user, prior, user] })
  const route = { provider, models: [{ id: model }], defaultContextWindow: 8192, defaultMaxTokens: 4096, defaultInput: ['text' as const] }
  const builtIn = resolveRouteModels(route).models[0]!
  const gateway = resolveRouteModels({ ...route, baseURL: 'https://gateway.example.com' }).models[0]!
  expect(codexPersistentContext(history, builtIn).messages).toMatchObject([
    { role: 'user' }, { role: 'assistant', providerThinkingLevel: 'disabled' }, { role: 'user' },
  ])
  expect(codexPersistentContext(history, gateway).messages[1]).not.toHaveProperty('providerThinkingLevel')
  expect(history.messages[1]).toHaveProperty('providerThinkingLevel', 'persistent')
})
