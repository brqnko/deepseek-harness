/** Plugin-owned text gesture handlers, scoped by the dispatching conversation. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TextInteractionArea, TextInteractionDefinition, TextInteractionGesture } from '../contract/text-interaction.ts'
import { ConversationDefinitionRegistry } from './definition-registry.ts'

/** Effect-owned registrations; each text area owns its active surface. */
export class ConversationInteractionRegistry extends ConversationDefinitionRegistry<TextInteractionDefinition> {
  private ids: readonly string[] = []

  /**
   * Register a synchronous handler and its keyed renderer identity.
   * @param definition - uniquely named plugin handler.
   * @returns idempotent disposer tied to the registering plugin's lifetime.
   */
  register(definition: TextInteractionDefinition): () => void {
    if (definition.id === '') throw new Error('text interaction ID must not be empty')
    return this.registerDefinition(definition.id, definition,
      `Duplicate text interaction: ${definition.id}`, `uiConversation.interactions.register(${JSON.stringify(definition.id)})`)
  }

  /**
   * Offer a gesture until one handler opens its surface; opening never prevents browser defaults.
   * @param sessionId - conversation where the gesture occurred.
   * @param gesture - synchronous access to the browser event and DOM text.
   * @param area - source area; defaults to Chat for existing callers.
   * @returns selected renderer ID, or null when no plugin opens a surface.
   */
  dispatch(sessionId: SessionId, gesture: TextInteractionGesture, area: TextInteractionArea = 'chat'): string | null {
    for (const definition of this.entries()) {
      if (definition.areas === undefined ? area !== 'chat' : !definition.areas.includes(area)) continue
      const state = { opened: false }
      let dispatching = true
      try {
        definition.onInteraction({
          ...gesture, sessionId, area,
          open: () => { if (dispatching) state.opened = true },
          preventDefault: () => { if (dispatching) gesture.preventDefault() },
        })
      } finally { dispatching = false }
      if (state.opened) return definition.id
    }
    return null
  }

  /**
   * Observe registration changes so text areas can dismiss stale surfaces.
   * @returns stable IDs until the registry changes.
   */
  getSnapshot(): readonly string[] {
    return this.ids
  }

  protected override refresh(): void {
    this.ids = [...this.definitions.keys()]
    super.refresh()
  }
}
