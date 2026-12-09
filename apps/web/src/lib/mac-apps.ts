/**
 * The Mac apps a Mac can share with bots (`apple.rs` on the daemon), in the
 * order Settings, Environments shows them. Each is turned on for bots as its
 * own plugin in Settings, Plugins; a Mac shares it here.
 */
export const MAC_APPS: { description: string; id: string; name: string }[] = [
  { description: 'Events in every calendar this Mac shows.', id: 'calendar', name: 'Calendar' },
  { description: 'Lists and reminders.', id: 'reminders', name: 'Reminders' },
  { description: 'Looking people up. Bots only read.', id: 'contacts', name: 'Contacts' },
  { description: 'Finding, reading and writing notes.', id: 'notes', name: 'Notes' },
  { description: 'Reading the inbox and drafting. You press Send.', id: 'mail', name: 'Mail' },
  {
    description: 'Reading conversations and drafting. You press Send. Needs Full Disk Access for Hexbot.',
    id: 'messages',
    name: 'Messages'
  },
  { description: 'Where this Mac is, only when a bot asks.', id: 'location', name: 'Location' }
]

/** "Mail and Notes", or "Calendar, Mail and Notes". */
export function macAppNames(ids: string[]): string {
  const names = MAC_APPS.filter(app => ids.includes(app.id)).map(app => app.name)

  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '')
}

/** `on` with `id` turned on or off, in the shown order. */
export function withMacApp(on: string[], id: string, next: boolean): string[] {
  return MAC_APPS.map(app => app.id).filter(other => (other === id ? next : on.includes(other)))
}
