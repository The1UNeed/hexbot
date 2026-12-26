import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'

import { useFileComments } from '../../stores/file-comments'

import { MessageMenu, saidBy, Transcript } from './message-menu'

const bubble = (name: string, text: string, chat: null | string, row?: string) => (
  <MessageMenu chat={chat} from={{ name }} reactIn="chat" row={row} text={text}>
    <div data-testid={name}>
      <p {...saidBy({ name })}>{text}</p>
    </div>
  </MessageMenu>
)

const waiting = () => useFileComments.getState().byChat.chat ?? []
const items = () => screen.getAllByRole('menuitem').map(item => item.textContent)

const select = (from: string, start: number, to: string, end: number) =>
  act(() => {
    const words = (name: string) => screen.getByTestId(name).querySelector('p')!.firstChild!
    document.getSelection()!.setBaseAndExtent(words(from), start, words(to), end)
    document.dispatchEvent(new Event('selectionchange'))
  })

describe('message menu', () => {
  beforeEach(() => {
    document.getSelection()?.removeAllRanges()
    useFileComments.setState({ byChat: {}, outbox: {} })
    // jsdom draws nothing, so a selection has no place on the page.
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList
  })

  it('replies to a whole message on right click', async () => {
    render(bubble('Owl', 'The **ferry** costs $24.', 'chat', 'a1'))
    fireEvent.contextMenu(screen.getByTestId('Owl'))
    expect(await screen.findByRole('menuitem', { name: 'thumbs up' })).toBeVisible()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reply' }))
    expect(waiting()).toMatchObject([{ message: true, name: 'Owl', quote: 'The ferry costs $24.' }])
  })

  it('only copies where you can only read', async () => {
    render(bubble('Owl', 'The ferry', null))
    fireEvent.contextMenu(screen.getByTestId('Owl'))
    await screen.findByRole('menu')
    expect(items()).toEqual(['Copy'])
  })

  it('a selection shows a plus that quotes each message it covers', async () => {
    render(
      <Transcript chat="chat">
        {bubble('Owl', 'The ferry costs $24.', 'chat')}
        {bubble('Me', 'And the bus?', 'chat')}
      </Transcript>
    )
    expect(screen.queryByRole('button', { name: 'Add to message' })).toBeNull()
    select('Owl', 4, 'Me', 11)
    fireEvent.click(screen.getByRole('button', { name: 'Add to message' }))
    expect(waiting().map(({ name, quote }) => [name, quote])).toEqual([
      ['Owl', 'ferry costs $24.'],
      ['Me', 'And the bus']
    ])
    expect(document.getSelection()!.isCollapsed).toBe(true)
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Add to message' })).toBeNull()
    )
  })

  it('a right click on selected words replies to those words', async () => {
    render(<Transcript chat="chat">{bubble('Owl', 'The ferry costs $24.', 'chat')}</Transcript>)
    select('Owl', 4, 'Owl', 9)
    fireEvent.pointerDown(screen.getByTestId('Owl'), { button: 2 })
    fireEvent.contextMenu(screen.getByTestId('Owl'))
    // Pressing an item lets the selection go before it runs.
    act(() => document.getSelection()!.removeAllRanges())
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Reply' }))
    expect(waiting().map(quote => quote.quote)).toEqual(['ferry'])
  })
})
