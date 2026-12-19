import { cleanup, render } from '@testing-library/react'
import type * as reactMarkdown from 'react-markdown'

import { splitStreamingBlocks } from './markdown'

import { Markdown } from '.'

const parse = vi.hoisted(() => vi.fn())

vi.mock('react-markdown', async original => {
  const actual = await original<typeof reactMarkdown>()

  return {
    ...actual,
    default: (options: Parameters<typeof actual.default>[0]) => {
      parse(options.children)

      return actual.default(options)
    }
  }
})

afterEach(() => {
  cleanup()
  parse.mockClear()
})

it('draws a finished message again without parsing it, but keeps no revision still being written', () => {
  render(<Markdown text="A finished **reply**." />)
  cleanup()
  render(<Markdown text="A finished **reply**." />)
  expect(parse).toHaveBeenCalledTimes(1)

  // Each streamed revision is parsed and dropped, so it cannot push finished messages out.
  render(<Markdown streaming text="A reply still" />)
  cleanup()
  render(<Markdown streaming text="A reply still" />)
  expect(parse).toHaveBeenCalledTimes(3)
})

it('caches completed streamed blocks and only re-parses the active trailing block', () => {
  const first = 'First **completed** block.'
  const { rerender } = render(<Markdown streaming text={`${first}\n\nSecond`} />)
  expect(parse).toHaveBeenCalledTimes(2)

  rerender(<Markdown streaming text={`${first}\n\nSecond block growing`} />)
  expect(parse).toHaveBeenCalledTimes(3)
  expect(parse).toHaveBeenLastCalledWith('Second block growing')

  rerender(<Markdown streaming text={`${first}\n\nSecond block growing more`} />)
  expect(parse).toHaveBeenCalledTimes(4)
  expect(parse).toHaveBeenLastCalledWith('Second block growing more')
})

it('never splits streaming Markdown inside fences, block math, tables, loose lists, or ref defs', () => {
  // Unclosed backtick & tilde fences containing blank lines
  expect(splitStreamingBlocks('```ts\nconst a = 1\n\nconst b = 2')).toHaveLength(1)
  expect(splitStreamingBlocks('~~~\nline 1\n\nline 2')).toHaveLength(1)

  // Closed fence followed by new block splits cleanly
  expect(splitStreamingBlocks('```ts\nconst a = 1\n\nconst b = 2\n```\n\nAfter')).toEqual([
    '```ts\nconst a = 1\n\nconst b = 2\n```',
    'After'
  ])

  // Unclosed $$ and \[ \] display math containing blank lines
  expect(splitStreamingBlocks('$$\na = 1\n\nb = 2')).toHaveLength(1)
  expect(splitStreamingBlocks('\\[\na = 1\n\nb = 2')).toHaveLength(1)

  // Loose ordered/unordered lists & indented continuations stay in one list block until a non-list block follows
  expect(splitStreamingBlocks('1. First\n\n2. Second\n\n   Continuation')).toHaveLength(1)
  expect(splitStreamingBlocks('1. First\n\n2')).toHaveLength(1)
  expect(splitStreamingBlocks('1. First\n\n2. Second\n\nDone.')).toEqual([
    '1. First\n\n2. Second',
    'Done.'
  ])

  // A list interrupting a paragraph without a blank line still keeps loose items and indented fences intact
  expect(splitStreamingBlocks('Steps:\n1. First\n\n2. Second')).toHaveLength(1)
  expect(splitStreamingBlocks('Steps:\n1. Run:\n    ```sh\n    a\n\n    b\n    ```')).toHaveLength(
    1
  )

  // List-marker-line fenced code blocks do not invert parity for subsequent fenced blocks
  expect(
    splitStreamingBlocks(
      '- ```sh\n  echo a\n  ```\n\nSome paragraph\n\n```\nconst x = 1\n\nconst y = 2\n```'
    )
  ).toEqual(['- ```sh\n  echo a\n  ```', 'Some paragraph', '```\nconst x = 1\n\nconst y = 2\n```'])

  // Prose and indented-code $$ never open multiline flow math or corrupt later $$ blocks
  expect(splitStreamingBlocks('Costs $$100\n\n$$\na = 1\n\nb = 2\n$$')).toEqual([
    'Costs $$100',
    '$$\na = 1\n\nb = 2\n$$'
  ])
  expect(
    splitStreamingBlocks('    $$\n    not math\n\nAfter\n\n$$\na = 1\n\nb = 2\n$$')
  ).toEqual(['    $$\n    not math', 'After', '$$\na = 1\n\nb = 2\n$$'])

  // Tables stay intact until a blank line and following block
  expect(splitStreamingBlocks('| A | B |\n| - | - |\n| 1 | 2 |\n\nAfter')).toEqual([
    '| A | B |\n| - | - |\n| 1 | 2 |',
    'After'
  ])

  // Reference definitions keep the full document intact so links still resolve
  expect(splitStreamingBlocks('See [Hexbot][hb].\n\n[hb]: https://hexbot.app')).toHaveLength(1)
})
