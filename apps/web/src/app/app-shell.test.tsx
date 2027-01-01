import { act, fireEvent, render, screen } from '@testing-library/react'

import * as api from '../lib/api'
import { useBots } from '../stores/bots'
import { useMe } from '../stores/me'
import { useUi } from '../stores/ui'
import { fileTab, visualsActions } from '../stores/visuals'

import { AppShell } from './app-shell'
import { flushOpenFiles } from './conversation/file-tab'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ bot: 'scout', section: 'daily' })
}))

vi.mock('./conversation/thread-view', () => ({
  ThreadView: ({ thread }: { thread: { bot: string; peer: string } }) => (
    <div data-testid="thread-view" role="region" tabIndex={-1}>
      {thread.peer} ⇄ {thread.bot}
    </div>
  )
}))

vi.mock('./slots', () => ({
  ConversationColumn: () => (
    <div>
      Conversation
      <button data-testid="open-thread-btn" type="button">
        Open thread
      </button>
    </div>
  ),
  ProfilePanel: () => <div>Profile</div>,
  RosterColumn: () => (
    <div>
      Roster
      <button data-roster-id="bot:scout" type="button">
        Scout row
      </button>
    </div>
  )
}))

describe('AppShell', () => {
  beforeEach(() => {
    useBots.setState({ settled: true })
    useMe.setState({ loaded: true })
    useUi.setState({
      peerRoute: null,
      rightPanelOpen: true,
      sidebarWidth: 280,
      thread: null
    })
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
    )
  })

  it('opens and closes the compact roster drawer', () => {
    render(<AppShell />)
    const roster = screen.getByTestId('app-roster')
    const show = screen.getByRole('button', { name: 'Show roster' })

    expect(show).toHaveAttribute('aria-expanded', 'false')
    expect(roster).toHaveAttribute('data-open', 'false')
    fireEvent.click(show)
    expect(show).toHaveAttribute('aria-expanded', 'true')
    expect(roster).toHaveAttribute('data-open', 'true')
    const backdrop = screen.getByRole('button', { name: 'Hide roster' })
    fireEvent.click(backdrop)
    expect(show).toHaveAttribute('aria-expanded', 'false')
    expect(roster).toHaveAttribute('data-open', 'false')
    expect(backdrop).toBeDisabled()
    fireEvent.click(show)
    expect(screen.getByRole('button', { name: 'Hide roster' })).toBe(backdrop)
    expect(backdrop).toBeEnabled()
  })

  it('shows no name or face until bots and you have come over', () => {
    useBots.setState({ byName: {}, order: [], settled: false })
    useMe.setState({ loaded: false, me: null })
    render(<AppShell />)

    expect(screen.getByRole('status', { name: 'Loading Hexbot' })).toBeInTheDocument()
    expect(screen.queryByText('Roster')).toBeNull()
    expect(screen.queryByText('Conversation')).toBeNull()

    act(() => useBots.setState({ settled: true }))
    expect(screen.queryByText('Roster')).toBeNull()

    act(() => useMe.setState({ loaded: true }))
    expect(screen.getByText('Roster')).toBeInTheDocument()
    expect(screen.getByText('Conversation')).toBeInTheDocument()
  })

  it("opens at once with this device's copy when it has the bot being opened", () => {
    useBots.setState({
      byName: { scout: { name: 'scout' } as never },
      order: ['scout'],
      settled: false
    })
    useMe.setState({ loaded: false, me: { display_name: 'Alex' } as never })
    render(<AppShell />)

    expect(screen.getByText('Roster')).toBeInTheDocument()
  })

  it("waits for the daemon when this device's copy lacks the bot being opened", () => {
    useBots.setState({ byName: { owl: { name: 'owl' } as never }, order: ['owl'], settled: false })
    useMe.setState({ loaded: true })
    render(<AppShell />)

    expect(screen.getByRole('status', { name: 'Loading Hexbot' })).toBeInTheDocument()
  })

  it('opens a bot-to-bot thread full-view inside the main pane, hides the right panel, and manages focus', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
    )

    render(<AppShell />)
    expect(screen.getByText('Profile')).toBeInTheDocument()
    expect(screen.queryByTestId('thread-view')).toBeNull()

    const opener = screen.getByTestId('open-thread-btn')
    opener.focus()
    expect(document.activeElement).toBe(opener)

    act(() => useUi.getState().openThread({ bot: 'writer', peer: 'scout', sectionId: 'th1' }))

    const thread = screen.getByTestId('thread-view')
    expect(thread).toHaveTextContent('scout ⇄ writer')
    expect(thread.closest('section')).toHaveClass('hex-shell-main')
    expect(document.activeElement).toBe(thread)

    const panel = screen.getByText('Profile').closest('aside')!
    expect(panel).toHaveClass('opacity-0')
    expect(panel).toHaveAttribute('inert')

    // Closing makes the exiting thread inert and returns keyboard focus to the opener.
    act(() => useUi.getState().closeThread())
    expect(thread.parentElement).toHaveAttribute('inert')
    expect(document.activeElement).toBe(opener)
  })

  it.each([false, true])(
    'keeps the closing file panel intact and lets it reopen (compact %s)',
    compact => {
      vi.useFakeTimers()
      vi.stubGlobal('matchMedia', () => ({
        matches: compact,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
      useUi.setState({ rightPanelOpen: false })

      try {
        render(<AppShell />)
        act(() => visualsActions().openRecent())
        const tab = screen.getByRole('tab', { name: 'Recent' })
        const panel = tab.closest('aside')!

        fireEvent.click(screen.getByRole('button', { name: 'Close the side panel' }))
        expect(visualsActions().tabs).toHaveLength(0)
        expect(panel).toHaveAttribute('inert')
        expect(panel).toContainElement(tab)
        expect(screen.queryByText('Profile')).toBeNull()

        act(() => vi.advanceTimersByTime(80))
        act(() => visualsActions().openRecent())
        act(() => vi.advanceTimersByTime(300))
        expect(screen.getByRole('tab', { name: 'Recent' }).closest('aside')).toBe(panel)
        expect(panel).not.toHaveAttribute('inert')

        act(() => visualsActions().closeAll())
        act(() => vi.advanceTimersByTime(300))
        expect(panel).not.toBeInTheDocument()
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('keeps open files mounted beneath the details, and brings them back on top', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
    )
    render(<AppShell />)
    expect(screen.getByText('Profile')).toBeInTheDocument()

    act(() => visualsActions().openRecent())
    const recent = screen.getByRole('tab', { name: 'Recent' })
    expect(recent).toBeVisible()
    expect(screen.queryByText('Profile')).toBeNull()

    // The name pill puts the details on top; the tabs stay, hidden, beneath them.
    act(() => visualsActions().hide())
    expect(screen.getByText('Profile')).toBeInTheDocument()
    expect(recent).toBeInTheDocument()
    expect(recent).not.toBeVisible()

    act(() => visualsActions().show())
    expect(recent).toBeVisible()
    expect(screen.queryByText('Profile')).toBeNull()
    act(() => visualsActions().closeAll())
  })

  it('keeps a rejected edit mounted through mini chat and the window resizing', async () => {
    const media = new EventTarget() as EventTarget & { matches: boolean }
    media.matches = false
    vi.stubGlobal('matchMedia', () => media)

    const read = vi.spyOn(api, 'filesRead').mockResolvedValue({
      name: 'pins.conf',
      path: '/work/pins.conf',
      mime: 'text/plain',
      modified: 1,
      version: 'v1',
      size: 7,
      text: 'pin,use'
    })

    const write = vi.spyOn(api, 'filesWrite').mockRejectedValue(new Error('the file changed'))

    try {
      render(<AppShell />)
      act(() => {
        visualsActions().open(
          fileTab('pins.conf', { mime: 'text/plain', path: '/work/pins.conf', sessionId: 's' })
        )
      })
      const field = await screen.findByLabelText('pins.conf source')
      fireEvent.change(field, { target: { value: 'My unsaved edit' } })
      await act(async () => {
        expect(await flushOpenFiles()).toBe(false)
      })
      expect(await screen.findByRole('alert')).toHaveTextContent('the file changed')
      act(() => {
        visualsActions().hide()
        useUi.getState().openMiniChat('daily')
      })
      expect(field).toBeInTheDocument()
      expect(field.closest('aside')).toHaveClass('hex-shell-panel')
      act(() => {
        media.matches = true
        media.dispatchEvent(new Event('change'))
        useUi.getState().exitMiniChat()
      })
      act(() => {
        media.matches = false
        media.dispatchEvent(new Event('change'))
        visualsActions().show()
      })
      expect(field.closest('aside')).toHaveClass('hex-shell-dock')
      expect(screen.getByLabelText('pins.conf source')).toBe(field)
      expect(field).toHaveValue('My unsaved edit')
      expect(screen.getByRole('alert')).toHaveTextContent('the file changed')
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      act(() => {
        useUi.getState().exitMiniChat()
        visualsActions().closeAll()
      })
      read.mockRestore()
      write.mockRestore()
    }
  })

  it('hides the right panel on direct peer routes and closes the compact roster drawer on row click', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
    )
    render(<AppShell />)

    act(() => useUi.getState().setPeerRoute('peer-1'))
    expect(screen.getByText('Profile').closest('aside')).toHaveClass('opacity-0')

    // Opening a file tab from a peer route shows the visual panel beside it without quick tools.
    act(() =>
      visualsActions().open(
        fileTab('plan.md', {
          askable: false,
          mime: 'text/markdown',
          path: '/work/plan.md',
          sectionId: 'peer-1',
          sessionId: 'live-peer'
        })
      )
    )
    expect(screen.getByRole('tab', { name: /plan\.md/ }).closest('aside')).toHaveClass(
      'opacity-100'
    )
    act(() => visualsActions().closeAll())
    act(() => useUi.getState().setPeerRoute(null))

    // Even re-clicking the already-active bot row dismisses the narrow roster drawer.
    const show = screen.getByRole('button', { name: 'Show roster' })
    fireEvent.click(show)
    expect(show).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Scout row' }))
    expect(show).toHaveAttribute('aria-expanded', 'false')
  })
})
