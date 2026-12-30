/**
 * Search in the side panel: whether it is open, what was typed, and the
 * message a result asked the conversation to show. It belongs to the
 * conversation it was opened in: leaving it resets everything, except a jump
 * into the conversation being opened. Not persisted.
 */

import { create } from 'zustand'

export interface SearchJump {
  id: string
  nonce: number
  place?: string
}

export interface SearchState {
  close: () => void
  /**
   * A message to scroll to and flash: its id in a bot's chat, its seq in a
   * room. `place` is the section or room it is in, for a result from the
   * sidebar; without one it is the conversation on screen.
   */
  jump: null | SearchJump
  jumpTo: (id: string, place?: string) => void
  open: boolean
  query: string
  /** Clears search as `place`, a section or room, opens. */
  reset: (place?: string) => void
  setOpen: (open: boolean) => void
  setQuery: (query: string) => void
}

export const useSearch = create<SearchState>()(set => ({
  jump: null,
  open: false,
  query: '',

  close() {
    set({ open: false })
  },

  // A fresh nonce, so showing the same result twice scrolls to it again.
  jumpTo(id, place) {
    set(state => ({ jump: { id, nonce: (state.jump?.nonce ?? 0) + 1, place } }))
  },

  reset(place) {
    set(state => ({
      jump: place && state.jump?.place === place ? state.jump : null,
      open: false,
      query: ''
    }))
  },

  setOpen(open) {
    set({ open })
  },

  setQuery(query) {
    set({ query })
  }
}))

/** The jump meant for this conversation, not one for a conversation about to open. */
export const useJump = (place: string | undefined) =>
  useSearch(state => (state.jump?.place && state.jump.place !== place ? null : state.jump))

export const searchActions = () => useSearch.getState()
