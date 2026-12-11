/** Conversation text gestures and plugin-owned action surfaces. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

/** Areas that can offer text gestures in a Session. */
export type TextInteractionArea = 'chat' | 'document'

/** Browser gesture offered to text interaction consumers. */
export type TextInteractionTrigger = 'selection' | 'contextmenu'

/** Synchronous browser gesture; reading text does not imply source-data offsets. */
export interface TextInteractionGesture {
  readonly trigger: TextInteractionTrigger
  readonly hasSelection: boolean
  readonly readText: () => string | null
  /** Cancel the originating browser event during dispatch only. */
  readonly preventDefault: () => void
}

/** Scoped gesture offered to one registered plugin. */
export interface TextInteractionRequest extends TextInteractionGesture {
  readonly sessionId: SessionId
  readonly area: TextInteractionArea
  /** Select this plugin's keyed surface for the current gesture. */
  readonly open: () => void
}

/** One consumer whose ID also names its keyed Slot renderer. */
export interface TextInteractionDefinition {
  readonly id: string
  /** Admit gestures in these areas; omission limits the handler to Chat. */
  readonly areas?: readonly TextInteractionArea[]
  readonly onInteraction: (request: TextInteractionRequest) => void
}

/** Area-local actions provided to the currently selected plugin component. */
export interface TextInteractionSurface {
  readonly trigger: TextInteractionTrigger
  readonly dismiss: () => void
  readonly readText: () => string | null
  readonly clearSelection: () => void
}

/** Session-bound gesture dispatch and the live handler roster for one area. */
export interface TextInteractionInjected {
  readonly dispatchInteraction: (gesture: TextInteractionGesture, area: TextInteractionArea) => string | null
  readonly hooks: { readonly interactionIds: ObservableSnapshot<readonly string[]> }
}
