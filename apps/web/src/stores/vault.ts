/**
 * Settings, Vault: the items saved for the user's bots, without their
 * secrets, and the site icons they show. Refreshed when the page opens and
 * on `hexbot.vault.changed`, which every change sends, a bot's card and a
 * newly found icon included.
 */

import { create } from 'zustand'

import {
  vaultDelete,
  vaultGenerate,
  vaultIcons,
  type VaultInput,
  vaultList,
  vaultSave,
  vaultSetBots
} from '../lib/api'
import type { VaultItem, VaultKeyStore } from '../lib/types'
import { byTitle } from '../lib/vault'

import { connectionRead } from './connection'

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

export interface VaultState {
  provider?: string
  error: null | string
  generate: (input: {
    provider?: string
    host?: string
    notes?: string
    title: string
  }) => Promise<VaultItem>
  /** Site icons as `data:` URLs, by the icon id an item names. */
  icons: Record<string, string>
  items: VaultItem[]
  /** True once the page has asked for the list; events refresh only then. */
  loaded: boolean
  loading: boolean
  refresh: () => Promise<void>
  remove: (id: string) => Promise<void>
  /** Forget everything: another daemon has another vault. */
  reset: () => void
  save: (input: VaultInput) => Promise<VaultItem>
  /** From the bots the page showed, `expected`; a stale list is refused and read again. */
  setBots: (id: string, bots: null | string[], expected: null | string[]) => Promise<void>
  store: VaultKeyStore
}

/** Only the latest refresh may change the list or end the loading state. */
let latest = 0

export const useVault = create<VaultState>((set, get) => {
  const put = (item: VaultItem) =>
    set(state => ({
      items: byTitle([...state.items.filter(other => other.id !== item.id), item])
    }))

  const saved = (item: VaultItem) => {
    put(item)

    if (!get().store) {
      void get().refresh()
    }

    return item
  }

  return {
    error: null,
    icons: {},
    items: [],
    loaded: false,
    loading: false,
    store: null,

    async generate(input) {
      const { item } = await vaultGenerate(input)

      return saved(item)
    },

    async refresh() {
      const current = connectionRead()
      const mine = ++latest
      set({ error: null, loaded: true, loading: true })

      try {
        const list = await vaultList()

        // A newer refresh, or another daemon, has the page now.
        if (!current() || mine !== latest) {
          return
        }

        set({ items: list.items, store: list.store, provider: list.provider })

        // Icons only decorate the list: one that fails to load leaves letters.
        if (list.items.some(item => item.icon && !get().icons[item.icon])) {
          // One that fails keeps the icons already shown.
          const loaded = await vaultIcons().catch(() => null)

          if (loaded && current() && mine === latest) {
            set({ icons: loaded.icons })
          }
        }
      } catch (error) {
        if (current() && mine === latest) {
          set({ error: errorText(error), items: [], provider: undefined, store: null })
        }
      } finally {
        if (mine === latest) {
          set({ loading: false })
        }
      }
    },

    async remove(id) {
      await vaultDelete(id)
      set(state => ({ items: state.items.filter(item => item.id !== id) }))
    },

    reset() {
      latest++
      set({
        provider: undefined,
        error: null,
        icons: {},
        items: [],
        loaded: false,
        loading: false,
        store: null
      })
    },

    async save(input) {
      const { item } = await vaultSave(input)

      return saved(item)
    },

    async setBots(id, bots, expected) {
      try {
        const { item } = await vaultSetBots(id, bots, expected)
        put(item)
      } catch (error) {
        // Changed elsewhere: show the list as it is now.
        if ((error as { code?: number }).code === 4209) {
          void get().refresh()
        }

        throw error
      }
    }
  }
})

export function refreshVaultIfLoaded(): void {
  if (useVault.getState().loaded) {
    void useVault.getState().refresh()
  }
}
