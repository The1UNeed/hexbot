import { expect, it } from 'vitest'

import { recentFiles } from '../../../web/src/lib/recent-files'
import { chatFiles } from './recent-files'

it("lists the chat's files, newest first, as the app's Recent page does", () => {
  const files = recentFiles(
    chatFiles([
      {
        attachments: [{ name: 'brief.pdf', path: '/up/0123456789abcdef0123456789abcdef-brief.pdf' }],
        createdAt: 1000,
        id: 'a',
        role: 'user',
        text: 'Read this'
      },
      {
        createdAt: 2000,
        id: 'b',
        role: 'assistant',
        text: 'Done',
        tools: [
          { args: { path: '/work/plan.md' }, detail: '', id: 't', name: 'write', status: 'ok' },
          { args: { path: '/work/old.md' }, detail: '', id: 'u', name: 'write', status: 'error' }
        ]
      }
    ]),
    [{ at: 500, name: 'notes.txt', path: '/work/notes.txt' }]
  )

  expect(files.map(file => [file.name, file.source])).toEqual([
    ['plan.md', 'written'],
    ['brief.pdf', 'attached'],
    ['notes.txt', 'opened']
  ])
})
