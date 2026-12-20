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

  // List-scoped fences stop splitting from the list onward (preserving earlier cached blocks without parity risk)
  expect(
    splitStreamingBlocks(
      'Intro\n\n- ```sh\n  echo a\n  ```\n\nSome paragraph\n\n```\nconst x = 1\n\nconst y = 2\n```'
    )
  ).toEqual([
    'Intro',
    '- ```sh\n  echo a\n  ```\n\nSome paragraph\n\n```\nconst x = 1\n\nconst y = 2\n```'
  ])
  expect(
    splitStreamingBlocks(
      '- item\n\n      ```\n      not a fence\n\nParagraph\n\n```\nconst a = 1\n\nconst b = 2\n```'
    )
  ).toHaveLength(1)
  expect(
    splitStreamingBlocks(
      '1. First\n\n   ```\n   a\n\n   b\n```\n\nParagraph\n\n```\nc\n\nd\n```'
    )
  ).toHaveLength(1)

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

  // Raw HTML comments and HTML blocks outside fences conservatively fall back to whole-document parse,
  // while HTML inside fenced code blocks and autolinks still split and cache normally
  expect(splitStreamingBlocks('<!--\n\nhidden\n\nstill hidden')).toHaveLength(1)
  expect(splitStreamingBlocks('<!--\n\nhidden\n\n-->\n\nvisible')).toHaveLength(1)
  expect(splitStreamingBlocks('<pre>\nfoo\n\nbar\n</pre>\n\nvisible')).toHaveLength(1)
  expect(splitStreamingBlocks('<div>\n```\n</div>\n\nParagraph\n\n```\na\n\nb\n```')).toHaveLength(
    1
  )
  expect(splitStreamingBlocks('1. item 1\n  <!--\n\nhidden\n\n-->\n\nvisible')).toHaveLength(1)
  expect(
    splitStreamingBlocks(
      '- item 1\n  <!--\n  ```\n  -->\n\nParagraph\n\n```\nconst a = 1\n\nconst b = 2\n```'
    )
  ).toHaveLength(1)
  expect(splitStreamingBlocks('```html\n<!--\n\nhidden\n\n-->\n```\n\nvisible')).toEqual([
    '```html\n<!--\n\nhidden\n\n-->\n```',
    'visible'
  ])
  expect(splitStreamingBlocks('<https://hexbot.app>\n\nAfter')).toEqual([
    '<https://hexbot.app>',
    'After'
  ])

  // List-adjacent 1–3 space fences and unmatched \[ before HTML/fences stay intact without parity corruption
  expect(
    splitStreamingBlocks('- item\n# Heading\n\n  ```ts\nconst a = 1\n\nconst b = 2\n  ```')
  ).toHaveLength(1)
  expect(
    splitStreamingBlocks('1. First\n\n2026\n\n   ```ts\nconst a = 1\n\nconst b = 2\n   ```')
  ).toEqual(['1. First', '2026', '   ```ts\nconst a = 1\n\nconst b = 2\n   ```'])
  expect(
    splitStreamingBlocks('- item\n  \t```sh\n  \\[\n  ```\n\nParagraph 1\n\nParagraph 2')
  ).toHaveLength(1)
  expect(splitStreamingBlocks('foo \\[ bar\n<!--\n\\]\n\nhidden\n\n-->\n\nvisible')).toHaveLength(1)
  expect(
    splitStreamingBlocks(
      'a \\[ b\n```\n\\]\n```\n\nParagraph 1\n\n```\nconst a = 1\n\nconst b = 2\n```'
    )
  ).toHaveLength(1)
  expect(
    splitStreamingBlocks(
      'foo \\[ bar\n- item\n    ```\n  \\]\n\n  still in fence\n\n  ```\n\nParagraph\n\n```\nx\n\ny\n```'
    )
  ).toHaveLength(1)
  expect(
    splitStreamingBlocks('foo \\[ bar\n- item\n    <!--\n  \\]\n\n  hidden\n\n  -->\n\nvisible')
  ).toHaveLength(1)
  expect(splitStreamingBlocks('foo \\[ bar\n1. item 1\n   \\]\n\n1. item 2')).toHaveLength(1)
  expect(splitStreamingBlocks('foo \\[ bar\n\n    code 1\n    \\]\n\n    code 2')).toHaveLength(1)
  expect(splitStreamingBlocks('\\[\na\n    \\]\n\nParagraph 1\n\nParagraph 2')).toHaveLength(1)
  expect(splitStreamingBlocks('    \\[\na\n\\]\n\nParagraph 1\n\nParagraph 2')).toHaveLength(1)
  expect(splitStreamingBlocks('- item\n  \\[\n  a\n\\]\n\nP1\n\nP2')).toHaveLength(1)
  expect(
    splitStreamingBlocks('\\[ x \\] foo \\[\nbar\n\\]\n\nParagraph 1\n\nParagraph 2')
  ).toHaveLength(1)
  expect(
    splitStreamingBlocks('\\[\na\n\\] foo \\[ b \\]\n\nParagraph 1\n\nParagraph 2')
  ).toHaveLength(1)
  expect(
    splitStreamingBlocks('\\[\na\n\\] foo \\\\]\n\nParagraph 1\n\nParagraph 2')
  ).toHaveLength(1)
  expect(splitStreamingBlocks('\\[\na\n> ```\nb\n\\]\n\n\\( x \\)\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('\\[\na ~~~ b\n\\]\n\n\\( x \\)\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('\\[\n\\[ x \\]\n\\]\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('\\[ a\nb \\] foo \\[ c\nd \\]\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('`x` \\[ a \\]\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('\\[ a \\] `x`\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('[x](y) \\[ a \\]\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('\\[ $$\na\n\\]\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('\\[ $$ \\]\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('\\[\n\\($\\)\n\\]\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('$$\n\\($\\)\n$$\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('\\($\\)\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('$$ \\(a\\)\nx\n$$\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('$$ ```\n$$\n\n\\( x \\)\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('\\[$\\] x\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('$\\[$\\]\n\nP1\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('````md\n```\n````\n\n\\( x \\)\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('Use ``` in markdown\n\n\\( x \\)\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks('```\nx\n``````\n\n\\( x \\)\n\nP2')).toHaveLength(1)
  expect(splitStreamingBlocks(' \tcode 1\n\n \tcode 2')).toHaveLength(1)
  expect(splitStreamingBlocks('# Heading\n    code 1\n\n    code 2')).toHaveLength(1)
  expect(splitStreamingBlocks(' \tc\n\n\t\nP1')).toEqual([' \tc\n\n\t', 'P1'])
  expect(splitStreamingBlocks('- item\n\n      code\n\n       \nP1')).toEqual([
    '- item\n\n      code\n\n       ',
    'P1'
  ])
  expect(splitStreamingBlocks('    code\n\n2. b\n\n3. c')).toHaveLength(1)
  expect(splitStreamingBlocks('    code\n\n-')).toHaveLength(1)
  expect(splitStreamingBlocks('    code\n\n> 2. b')).toHaveLength(1)
  expect(splitStreamingBlocks('    code\n\n> -')).toHaveLength(1)
  expect(splitStreamingBlocks('    code\n\n2. b\n\n    code2\n\n> 2. c')).toHaveLength(1)
  expect(splitStreamingBlocks('100. item\n\n    code2\n    code3\n\n> 2. c')).toHaveLength(1)
  expect(splitStreamingBlocks('Intro\n\n\\[\nE = mc^2\n\\]\n\nAfter 1\n\nAfter 2')).toEqual([
    'Intro',
    '\\[\nE = mc^2\n\\]',
    'After 1',
    'After 2'
  ])
  expect(splitStreamingBlocks('Intro\n\n\\[ E = mc^2 \\]\n\nAfter 1\n\nAfter 2')).toEqual([
    'Intro',
    '\\[ E = mc^2 \\]',
    'After 1',
    'After 2'
  ])

  // Indented code followed immediately by a list or bracket math exits indented-code mode cleanly
  expect(splitStreamingBlocks('    code\n- item 1\n\n- item 2')).toHaveLength(1)
  expect(splitStreamingBlocks('    code\n\\[\na\n\nb\n\\]')).toHaveLength(1)

  // Reference definitions (top-level, container-nested, escaped brackets, multiline, or trailing \) keep full doc intact
  expect(splitStreamingBlocks('See [Hexbot][hb].\n\n[hb]: https://hexbot.app')).toHaveLength(1)
  expect(splitStreamingBlocks('> [ref]: https://example.com\n\nSee [ref].')).toHaveLength(1)
  expect(splitStreamingBlocks('- [ref]: https://example.com\n\nSee [ref].')).toHaveLength(1)
  expect(splitStreamingBlocks('1. [ref]: https://example.com\n\nSee [ref].')).toHaveLength(1)
  expect(
    splitStreamingBlocks('- item\n\n  [ref]: https://example.com\n\nSee [ref].')
  ).toHaveLength(1)
  expect(
    splitStreamingBlocks('[foo\\]bar]: https://example.com\n\nSee [foo\\]bar].')
  ).toHaveLength(1)
  expect(splitStreamingBlocks('See [foo\nbar].\n\n[foo\nbar]: https://example.com')).toHaveLength(1)
  expect(
    splitStreamingBlocks('See [foo\\\nbar].\n\n[foo\\\nbar]: https://example.com')
  ).toHaveLength(1)
  expect(
    splitStreamingBlocks('See [foo\\\r\nbar].\r\n\r\n[foo\\\r\nbar]: https://example.com')
  ).toHaveLength(1)
})

it('renders identical DOM for streamed vs complete Markdown across tricky edge cases', () => {
  const cases = [
    'Intro\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\nAfter',
    'Intro\n\n\\[\nE = mc^2\n\\]\n\nAfter',
    '$$ \\(a\\)\nx\n$$\n\nP1\n\nP2',
    '\\[$\\] x\n\nP1\n\nP2',
    '````md\n```\n````\n\n\\( x \\)\n\nP2',
    'Use ``` in markdown\n\n\\( x \\)\n\nP2',
    ' \tcode 1\n\n \tcode 2',
    '# Heading\n    code 1\n\n    code 2',
    ' \tc\n\n\t\nP1',
    '- item\n\n      code\n\n       \nP1',
    '    code\n\n2. b\n\n3. c',
    '    code\n\n-',
    '    code\n\n> 2. b',
    '    code\n\n> -',
    '    code\n\n2. b\n\n    code2\n\n> 2. c',
    '100. item\n\n    code2\n    code3\n\n> 2. c',
    '<!--\n\nhidden\n\n-->\n\nvisible',
    '> [ref]: https://example.com\n\nSee [ref].'
  ]

  const normalize = (html: string) => html.replace(/>\n+</g, '><')

  for (const text of cases) {
    const whole = render(<Markdown text={text} />)
    const wholeHtml = normalize(whole.container.innerHTML)
    whole.unmount()

    const streamed = render(<Markdown streaming text={text} />)
    expect(normalize(streamed.container.innerHTML)).toBe(wholeHtml)
    streamed.unmount()
  }
})
