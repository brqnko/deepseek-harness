/** Codex Persistent is a client mode, not a fixed reasoning effort or a hosted clock tool. */
import type { Api, Context, Model } from '@earendil-works/pi-ai'

/**
 * Codex's wire alias for Persistent, including configuration_update items.
 * @see https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L36-L38
 */
export const CODEX_PERSISTENT_EFFORT = 'disabled'

// GPT-6.3 Astra's Codex turn budget and renewal interval, in milliseconds.
const TURN_BUDGET = 24 * 60 * 60 * 1000
const RENEW_AFTER = TURN_BUDGET / 2
const ENTER = `<persistent_mode>
Work persistently toward the user's goal. Check results, correct mistakes, and continue useful work within the requested scope. Respect approvals, user time limits and stop requests. Finish when the result is verified or further progress requires the user. The deadline is a budget, not a reason to wait.
</persistent_mode>`
const LEAVE = '<persistent_mode>Previous persistent-mode instructions and deadlines no longer apply.</persistent_mode>'

function utc(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
}

/**
 * Reject timestamps that would fail while formatting a replayed deadline.
 * @param value - request timestamp from durable replay data.
 * @returns whether both the request and its deadline can be rendered as UTC dates.
 */
export function validPersistentTime(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && Number.isFinite(new Date(value + TURN_BUDGET).getTime())
}

/**
 * Reconstruct Codex's developer notices from the same-model response history. Each notice precedes
 * the assistant output it conditioned, so stateless replay retains the original request prefix.
 * @param context - converted pi-ai messages, never modified in place.
 * @param model - actual route after any peak substitution.
 * @param persistentAt - request time in epoch milliseconds, absent outside Persistent.
 * @returns the context with native effort aliases and active or retired turn instructions.
 */
export function codexPersistentContext(context: Context, model: Model<Api>, persistentAt?: number): Context {
  if (model.api !== 'openai-codex-responses' || model.provider !== 'openai-codex' || model.id !== 'gpt-6.3-astra') return context
  const eligible = 'codexPersistent' in model && model.codexPersistent === true
  const messages: Context['messages'] = []
  let active = false
  let budgetStart: number | undefined
  function notice(content: string): void {
    messages.push({ role: 'system', content, timestamp: 0 })
  }
  function update(at: number | undefined): void {
    if (at === undefined) {
      if (active) notice(LEAVE)
      active = false
      budgetStart = undefined
      return
    }
    if (!active) notice(ENTER)
    active = true
    if (budgetStart === undefined || at - budgetStart >= RENEW_AFTER) {
      budgetStart = at
      notice(`<developer_instructions>Use the available time to complete and verify the task.</developer_instructions>\n\nThe task deadline is ${utc(at + TURN_BUDGET)}.`)
    }
    notice(`<current_time_reminder>It is ${utc(at)}.</current_time_reminder>`)
  }
  for (const message of context.messages) {
    if (message.role !== 'assistant' || message.api !== model.api || message.provider !== model.provider || message.model !== model.id) {
      messages.push(message)
      continue
    }
    // Older sessions recorded the UI label as the provider effort. Never forward that label,
    // including after the profile has moved to a gateway or replaced the inherited levels.
    const historical = message.providerThinkingLevel === 'persistent'
      || (message.providerThinkingLevel === CODEX_PERSISTENT_EFFORT && message.timestamp !== 0)
    if (historical && !eligible) {
      const { providerThinkingLevel: _effort, ...plain } = message
      messages.push(plain)
      continue
    }
    update(historical && message.timestamp !== 0 ? message.timestamp : undefined)
    messages.push(message.providerThinkingLevel === 'persistent'
      ? { ...message, providerThinkingLevel: CODEX_PERSISTENT_EFFORT }
      : message)
    if (message.stopReason !== 'toolUse') budgetStart = undefined
  }
  update(persistentAt)
  return { ...context, messages }
}
