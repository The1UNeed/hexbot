import { recentFiles, rememberOpened, toolFiles } from './recent-files'

describe('toolFiles', () => {
  it('names the files the bot shared, wrote or edited, once each, and skips failed steps', () => {
    expect(
      toolFiles([
        { args: { path: '/work/plan.md' }, name: 'write', status: 'ok' },
        { args: '{"path":"/work/plan.md"}', name: 'edit', status: 'ok' },
        { args: { path: '/work/report.pdf' }, name: 'hexbot_share_file', status: 'ok' },
        { args: { path: '/work/broken.md' }, name: 'write', status: 'error' },
        { args: { command: 'ls' }, name: 'bash', status: 'ok' },
        { args: { file_path: '/work/notes.txt' }, name: 'write_file', status: 'ok' },
        // A relative write is the same file spelled again, with nowhere to open it from;
        // a relative share opens as its chat card does.
        { args: { path: 'plan.md' }, name: 'edit', status: 'ok' },
        { args: { path: 'summary.md' }, name: 'hexbot_share_file', status: 'ok' }
      ])
    ).toEqual([
      { path: '/work/plan.md', source: 'written' },
      { path: '/work/report.pdf', source: 'shared' },
      { path: '/work/notes.txt', source: 'written' },
      { path: 'summary.md', source: 'shared' }
    ])
  })
})

describe('recentFiles', () => {
  it('lists each file once, as it last came up, newest first', () => {
    const files = recentFiles(
      [
        { at: 1000, name: 'plan.md', path: '/work/plan.md', source: 'attached' },
        { at: 2000, name: 'chart.csv', path: '/work/chart.csv', source: 'shared' },
        { at: 3000, name: 'plan.md', path: '/work/plan.md', source: 'written' }
      ],
      [{ at: 2500, name: 'chart.csv', path: '/work/chart.csv' }]
    )

    expect(files.map(file => [file.name, file.source])).toEqual([
      ['plan.md', 'written'],
      ['chart.csv', 'opened']
    ])
    expect(files[1]!.mime).toBe('text/csv')
  })

  it('keeps a chat read back without times newest first, and leaves out files with nowhere to open from', () => {
    const files = recentFiles([
      { at: 0, name: 'first.md', path: '/a/first.md', source: 'attached' },
      { at: 0, name: 'gone.md', source: 'attached' },
      { at: 0, name: 'second.md', path: '/a/second.md', source: 'written' }
    ])

    expect(files.map(file => file.name)).toEqual(['second.md', 'first.md'])
  })

  it('holds at most the limit', () => {
    const chat = Array.from({ length: 40 }, (_, index) => ({
      at: index,
      name: `${index}.md`,
      path: `/a/${index}.md`
    }))

    expect(recentFiles(chat, [], 5).map(file => file.name)).toEqual([
      '39.md',
      '38.md',
      '37.md',
      '36.md',
      '35.md'
    ])
  })
})

describe('rememberOpened', () => {
  it('puts the file first, once, and never remembers one only this page holds', () => {
    const list = rememberOpened(
      [
        { at: 1, name: 'a.md', path: '/a.md' },
        { at: 2, name: 'b.md', path: '/b.md' }
      ],
      { at: 3, name: 'b.md', path: '/b.md' }
    )

    expect(list.map(file => [file.path, file.at])).toEqual([
      ['/b.md', 3],
      ['/a.md', 1]
    ])
    expect(rememberOpened(list, { at: 4, name: 'x.pdf', url: 'blob:x' })).toEqual(list)
  })
})
