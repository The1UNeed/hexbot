import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import * as api from '../../lib/api'
import type { Message } from '../../lib/types'
import {
  resetTranscriptEffects,
  setTranscriptEffects,
  useTranscripts
} from '../../stores/transcripts'

import { MessageRow, TurnStatus } from './index'

const message = (partial: Partial<Message>): Message => ({
  attachments: [],
  createdAt: 0,
  id: 'm',
  role: 'assistant',
  streaming: false,
  text: '',
  toolCalls: [],
  ...partial
})

const row = (partial: Partial<Message>) =>
  render(<MessageRow message={message(partial)} onImage={() => {}} onRetry={() => {}} />)

describe('MessageRow', () => {
  it('shows the words before loading nearby images and visual frames', async () => {
    const seen: (() => void)[] = []
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private notify: (entries: { isIntersecting: boolean }[]) => void) {}
        observe() {
          seen.push(() => this.notify([{ isIntersecting: true }]))
        }
        disconnect() {}
      }
    )

    const read = vi.spyOn(api, 'filesRead').mockResolvedValue({
      mediaUrl: 'https://daemon.test/api/media/sales',
      mime: 'image/png',
      modified: 0,
      name: 'sales.png',
      path: '/sales.png',
      size: 8,
      version: 'v'
    })

    try {
      const tool = { durationS: 1, result: 'ok', startedAt: 1, status: 'ok' as const }
      render(
        <MessageRow
          message={message({
            text: 'Your report is ready.',
            toolCalls: [
              {
                ...tool,
                args: { html: '<p>Totals</p>', title: 'Costs' },
                name: 'hexbot_show_html',
                toolId: 'v'
              },
              {
                ...tool,
                args: { path: 'sales.png' },
                imageDimensions: { 'sales.png': { width: 360, height: 720 } },
                name: 'hexbot_share_file',
                toolId: 'i'
              }
            ]
          })}
          onFile={() => {}}
          onImage={() => {}}
          onRetry={() => {}}
          sessionId="s"
        />
      )
      const text = screen.getByText('Your report is ready.')
      expect(text).toBeVisible()
      expect(read).not.toHaveBeenCalled()
      expect(screen.queryByTitle('Costs')).toBeNull()
      const frame = screen.getByTestId('media-frame')
      expect(parseFloat(frame.style.aspectRatio)).toBe(0.5)
      expect(frame.style.width).toBe('160px')
      expect(frame).toContainElement(screen.getByRole('status', { name: 'Loading sales.png' }))
      await act(async () => seen.forEach(start => start()))
      expect(read).toHaveBeenCalledOnce()
      const picture = await screen.findByAltText('sales.png')
      expect(frame).toContainElement(screen.getByText('Loading image…'))
      fireEvent.load(picture)
      expect(frame).toContainElement(picture)
      expect(parseFloat(frame.style.aspectRatio)).toBe(0.5)
      expect(screen.queryByText('Loading image…')).toBeNull()
      expect(screen.getByTitle('Costs')).toBeInTheDocument()
      expect(text).toBeVisible()
    } finally {
      read.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('shows new words alongside finished messages while the turn runs', () => {
    row({ parts: ['I will check.'], streaming: true, text: 'Do' })
    expect(screen.getByText('I will check.')).toBeInTheDocument()
    expect(screen.getByText('Do')).toBeVisible()
  })

  it('leaves the live line to the foot of the chat', () => {
    const typing = message({ streaming: true, text: 'Do' })
    const view = row(typing)
    expect(screen.queryByRole('status')).toBeNull()
    // Before its first words it draws nothing, so a card after it joins the bubble before.
    view.rerender(
      <MessageRow message={message({ streaming: true })} onImage={() => {}} onRetry={() => {}} />
    )
    expect(view.container).toBeEmptyDOMElement()
  })

  it('does not load a visual ahead of the first words, and allows a visual-only reply', () => {
    const toolCalls: Message['toolCalls'] = [
      {
        args: { html: '<p>chart</p>', title: 'Costs' },
        durationS: 0,
        name: 'hexbot_show_html',
        result: null,
        startedAt: 0,
        status: 'ok',
        toolId: 't1'
      }
    ]

    const view = row({ streaming: true, toolCalls })
    expect(screen.queryByTitle('Costs')).toBeNull()
    view.rerender(
      <MessageRow message={message({ toolCalls })} onImage={() => {}} onRetry={() => {}} />
    )
    expect(screen.getByTitle('Costs')).toBeInTheDocument()
  })

  it('draws each message of a finished turn as its own bubble', () => {
    row({ parts: ['I will check.'], text: 'Done.' })
    expect(screen.getByText('I will check.')).toBeInTheDocument()
    expect(screen.getByText('Done.')).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows a finished turn as its bubbles alone, past ones included', () => {
    row({
      createdAt: 1,
      text: 'I set my soul.',
      thinking: 'The user wants short answers.',
      toolCalls: [
        {
          args: { action: 'write', text: 'Warm but efficient.' },
          durationS: 1,
          name: 'hexbot_soul',
          result: '{"ok":true}',
          startedAt: 0,
          status: 'ok',
          toolId: 's1'
        },
        {
          args: { action: 'add', content: 'Files are local.' },
          durationS: 1,
          name: 'memory',
          result: '{"success":true}',
          startedAt: 0,
          status: 'ok',
          toolId: 'm1'
        },
        {
          args: null,
          durationS: 12,
          name: 'terminal',
          result: 'ok',
          startedAt: 0,
          status: 'ok',
          summary: 'ls',
          toolId: 't1'
        }
      ],
      workUntil: 13_000
    })

    expect(screen.getByTestId('bot-message')).toHaveTextContent(/^I set my soul\.$/)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText(/Soul updated|Memory updated|Thought for|Worked for/)).toBeNull()
    expect(screen.queryByText(/short answers|Warm but efficient|Files are local/)).toBeNull()
  })

  it('draws nothing for a step that only used tools, but keeps the gap above an ask', () => {
    const call = (name: string, args: Record<string, unknown> = {}) => ({
      args,
      durationS: 1,
      name,
      result: null,
      startedAt: 1,
      status: 'ok' as const,
      toolId: name
    })

    const { container } = row({ toolCalls: [call('hexbot_plugins')] })
    expect(container).toBeEmptyDOMElement()
    container.remove()

    row({ toolCalls: [call('message_bot', { to: 'writer' })] })
    expect(screen.getByTestId('bot-message')).toHaveClass('pt-4')
    expect(screen.getByTestId('asking-rows')).toBeInTheDocument()
  })

  it('keeps Copy beside your own messages', () => {
    row({ role: 'user', text: 'Hi' })
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument()
  })

  it('draws a visual between what the bot said first and its final reply', () => {
    row({
      parts: ['Here are the costs.'],
      text: 'March doubled.',
      toolCalls: [
        {
          args: { html: '<p>chart</p>', title: 'Costs' },
          durationS: 0,
          name: 'hexbot_show_html',
          result: null,
          startedAt: 0,
          status: 'ok',
          toolId: 't1'
        }
      ]
    })

    const frame = screen.getByTitle('Costs')
    expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
    expect(frame).toHaveAttribute('src', '/visual-frame.html')
    const before = screen.getByText('Here are the costs.')
    const after = screen.getByText('March doubled.')
    expect(before.compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(frame.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps the same frame when the final reply lands under it', () => {
    const toolCalls: Message['toolCalls'] = [
      {
        args: { html: '<p>chart</p>', title: 'Costs' },
        durationS: 0,
        name: 'hexbot_show_html',
        result: null,
        startedAt: 0,
        status: 'ok',
        toolId: 't1'
      }
    ]

    const view = row({ parts: ['Here are the costs.'], streaming: true, text: 'March', toolCalls })
    const frame = screen.getByTitle('Costs')

    view.rerender(
      <MessageRow
        message={message({ parts: ['Here are the costs.'], text: 'March doubled.', toolCalls })}
        onImage={() => {}}
        onRetry={() => {}}
      />
    )

    expect(screen.getByTitle('Costs')).toBe(frame)
    expect(frame.compareDocumentPosition(screen.getByText('March doubled.'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
  })
})

describe('TurnStatus', () => {
  it('shows work after messaging a teammate without duplicating a live ask', () => {
    const ask: Message['toolCalls'][number] = {
      args: { to: 'writer', wait: false },
      durationS: 1,
      name: 'message_bot',
      result: { status: 'sent' },
      startedAt: 0,
      status: 'ok',
      toolId: 'ask'
    }

    const sent = message({ toolCalls: [ask] })
    const { rerender } = render(<TurnStatus messages={[sent]} working />)
    expect(screen.getByRole('status', { name: 'Bot is working' })).toHaveTextContent('Working…')
    const asking = message({ toolCalls: [{ ...ask, status: 'running' }] })
    rerender(<TurnStatus messages={[asking, message({})]} working />)
    expect(screen.queryByRole('status')).toBeNull()
    // A step still running on an earlier message keeps its line.
    const step = { ...ask, name: 'terminal', status: 'running' as const, toolId: 'step' }
    rerender(<TurnStatus messages={[message({ toolCalls: [step] }), asking]} working />)
    expect(screen.getByRole('status')).toBeVisible()
  })

  it('stays working after a card ends the message while a step is checked, until the clear', () => {
    useTranscripts.setState({ bySession: {} })
    setTranscriptEffects({ ackApproval: vi.fn(), notify: vi.fn(), touchSection: vi.fn() })
    const actions = useTranscripts.getState()

    const row = () => {
      const { checking, messages } = useTranscripts.getState().bySession.s!

      return <TurnStatus checking={checking} messages={messages} />
    }

    actions.messageStart('s')
    actions.statusUpdate('s', { kind: 'checking', text: 'Checking this step' })
    const { rerender } = render(row())
    expect(screen.getByRole('status', { name: 'Bot is working' })).toBeVisible()
    // A card ends the message while the review still runs.
    actions.approvalRequest('s', { request_id: 'a' })
    resetTranscriptEffects()
    rerender(row())
    expect(screen.getByRole('status', { name: 'Bot is working' })).toBeVisible()
    actions.statusUpdate('s', { kind: 'checking', text: '' })
    rerender(row())
    expect(screen.queryByRole('status')).toBeNull()
  })
})

describe('MessageRow files', () => {
  const file = {
    id: 'f',
    kind: 'file' as const,
    mime: 'text/csv',
    name: 'pins.csv',
    path: '/s/attachments/pins.csv',
    size: 2048
  }

  const image = {
    dataUrl: 'data:image/png;base64,AA==',
    id: 'i',
    kind: 'image' as const,
    mime: 'image/png',
    name: 'board.png',
    size: 10
  }

  it('opens a picture over the chat and any other file beside it', () => {
    const onFile = vi.fn()
    const onImage = vi.fn()
    render(
      <MessageRow
        message={message({ attachments: [file, image], role: 'user', text: 'Check these' })}
        onFile={onFile}
        onImage={onImage}
        onRetry={() => {}}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open pins.csv beside the chat' }))
    expect(onFile).toHaveBeenCalledWith({
      mime: 'text/csv',
      name: 'pins.csv',
      path: '/s/attachments/pins.csv',
      url: undefined
    })
    expect(onImage).not.toHaveBeenCalled()

    fireEvent.click(screen.getByAltText('board.png'))
    expect(onImage).toHaveBeenCalledWith('data:image/png;base64,AA==', 'board.png')
  })

  it('reserves media from cached messages without starting a read until the chat opens', () => {
    const read = vi.spyOn(api, 'filesRead')

    const cached = (partial: Partial<Message>) => (
      <MessageRow message={message(partial)} onImage={() => {}} sessionId={null} />
    )

    try {
      render(
        cached({
          role: 'user',
          attachments: [{ ...image, dataUrl: undefined, path: '/s/attachments/board.png' }]
        })
      )
      render(
        cached({
          toolCalls: [
            {
              args: { path: 'clip.mp4' },
              durationS: 0,
              name: 'hexbot_share_file',
              result: 'ok',
              startedAt: 0,
              status: 'ok',
              toolId: 'clip'
            }
          ]
        })
      )
      expect(screen.getByRole('status', { name: 'Loading board.png' })).toBeVisible()
      expect(screen.getByRole('status', { name: 'Loading clip.mp4' })).toBeVisible()
      expect(read).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
    }
  })

  it('keeps Recall on a message of files alone, with nothing to copy', () => {
    const onRecall = vi.fn()
    render(
      <MessageRow
        message={message({ attachments: [file], role: 'user', text: '' })}
        onFile={() => {}}
        onImage={() => {}}
        onRecall={onRecall}
        onRetry={() => {}}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Recall' }))
    expect(onRecall).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
  })

  it('plays a video where it is', () => {
    render(
      <MessageRow
        message={message({
          attachments: [
            {
              id: 'v',
              kind: 'video',
              mime: 'video/mp4',
              name: 'bench.mp4',
              size: 4000,
              url: 'blob:bench'
            }
          ],
          role: 'user',
          text: ''
        })}
        onFile={() => {}}
        onImage={() => {}}
        onRetry={() => {}}
      />
    )

    const video = screen.getByLabelText('bench.mp4')
    expect(video.tagName).toBe('VIDEO')
    expect(video).toHaveAttribute('src', 'blob:bench')
    expect(video).toHaveAttribute('controls')
  })

  it('plays what the bot made or shared from the daemon, under its reply', async () => {
    const poster = 'data:image/jpeg;base64,/9j/'

    const thumbnail = vi
      .spyOn(api, 'videoThumbnail')
      .mockResolvedValueOnce(poster)
      .mockRejectedValue(new Error('Old daemon'))

    const read = vi.spyOn(api, 'filesRead').mockImplementation(async (_session, path) => ({
      mediaUrl: path.endsWith('.mp3')
        ? 'https://daemon.test/api/media/' + 'a'.repeat(32)
        : undefined,
      data_url: path.endsWith('.mp3') ? undefined : 'data:video/mp4;base64,AAAA',
      mime: path.endsWith('.mp3') ? 'audio/mpeg' : 'video/mp4',
      modified: 0,
      name: path.split('/').pop()!,
      path,
      size: 3,
      version: 'v'
    }))

    const made = vi.fn(() => 'blob:made')
    URL.createObjectURL = made
    URL.revokeObjectURL = vi.fn()

    const voice = '/home/profiles/owl/artifacts/audio/a1.mp3'

    render(
      <MessageRow
        message={message({
          text: 'Here it is.',
          toolCalls: [
            {
              args: { text: 'Hello' },
              durationS: 0,
              name: 'text_to_speech',
              // Live, a Pi result: its text and its details name the file once.
              result: {
                content: [{ text: JSON.stringify({ media: `MEDIA:${voice}` }), type: 'text' }],
                details: { file_path: voice, media: `MEDIA:${voice}` }
              },
              startedAt: 0,
              status: 'ok',
              toolId: 't'
            },
            {
              args: { path: 'clip.mp4' },
              durationS: 0,
              name: 'hexbot_share_file',
              result: '{"name":"clip.mp4","shared":true,"size":3}',
              startedAt: 0,
              status: 'ok',
              toolId: 's'
            },
            {
              // It shared the voice reply too: it still shows once.
              args: { path: voice },
              durationS: 0,
              name: 'hexbot_share_file',
              result: '{"name":"a1.mp3","shared":true,"size":3}',
              startedAt: 0,
              status: 'ok',
              toolId: 'v'
            },
            {
              args: { path: 'notes.md' },
              durationS: 0,
              name: 'hexbot_share_file',
              result: '{"name":"notes.md","shared":true,"size":3}',
              startedAt: 0,
              status: 'ok',
              toolId: 'n'
            },
            {
              args: {},
              durationS: 0,
              name: 'video_generate',
              // From history, the result's text.
              result: '{"media":"MEDIA:/art/videos/lake.mp4","video":"https://fal.test/lake"}',
              startedAt: 0,
              status: 'ok',
              toolId: 'g'
            },
            {
              args: { text: 'Again' },
              durationS: 0,
              name: 'text_to_speech',
              result: { error: 'speech provider did not create audio' },
              startedAt: 0,
              status: 'error',
              toolId: 'e'
            }
          ]
        })}
        onFile={() => {}}
        onImage={() => {}}
        onRetry={() => {}}
        sessionId="live-1"
      />
    )

    expect(await screen.findByAltText('')).toHaveAttribute('src', poster)
    expect(thumbnail).toHaveBeenCalledWith('live-1', 'clip.mp4')
    expect(document.querySelector('video')).toBeNull()
    expect(read).not.toHaveBeenCalled()
    thumbnail.mockRestore()
    fireEvent.click(screen.getByRole('button', { name: 'Load a1.mp3' }))
    expect(read.mock.calls).toEqual([['live-1', voice]])
    const clip = screen.getByRole('button', { name: 'Load clip.mp4' })
    const frame = clip.parentElement!
    fireEvent.click(clip)
    expect(frame).toContainElement(screen.getByRole('status', { name: 'Loading clip.mp4' }))
    fireEvent.click(screen.getByRole('button', { name: 'Load lake.mp4' }))

    const [audio, ...again] = await screen.findAllByLabelText('a1.mp3')
    expect(again).toEqual([])
    expect(audio!.tagName).toBe('AUDIO')
    expect(audio).toHaveAttribute('src', 'https://daemon.test/api/media/' + 'a'.repeat(32))
    const player = await screen.findByLabelText('clip.mp4')
    expect(player.tagName).toBe('VIDEO')
    expect(frame).toContainElement(screen.getByRole('status', { name: 'Loading clip.mp4' }))
    fireEvent.loadedMetadata(player)
    expect(screen.queryByRole('status', { name: 'Loading clip.mp4' })).toBeNull()
    expect(frame).toContainElement(player)
    expect((await screen.findByLabelText('lake.mp4')).tagName).toBe('VIDEO')
    // A shared document stays a card that opens beside the chat.
    expect(
      screen.getByRole('button', { name: 'Open notes.md beside the chat' })
    ).toBeInTheDocument()
    expect(read.mock.calls.map(call => call[1]).sort()).toEqual(
      ['/art/videos/lake.mp4', 'clip.mp4', voice].sort()
    )
    // The players sit under the reply, with the files it shared.
    expect(
      audio!.compareDocumentPosition(screen.getByText('Here it is.')) &
        Node.DOCUMENT_POSITION_PRECEDING
    ).toBeTruthy()
    fireEvent.error(audio!)
    read.mockResolvedValueOnce({
      mime: 'audio/mpeg',
      modified: 1,
      name: 'a1.mp3',
      path: voice,
      size: 3,
      version: 'new',
      mediaUrl: 'https://daemon.test/api/media/' + 'b'.repeat(32)
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Reload a1.mp3' }))
    expect(await screen.findByLabelText('a1.mp3')).toHaveAttribute(
      'src',
      'https://daemon.test/api/media/' + 'b'.repeat(32)
    )
    expect(read.mock.calls.at(-1)).toEqual(['live-1', voice])
    read.mockRestore()
  })

  it('shows no media in a room', () => {
    row({
      text: 'Here it is.',
      toolCalls: [
        {
          args: {},
          durationS: 0,
          name: 'text_to_speech',
          result: '{"media":"MEDIA:/home/artifacts/audio/a1.mp3"}',
          startedAt: 0,
          status: 'ok',
          toolId: 't'
        }
      ]
    })

    expect(screen.getByText('Here it is.')).toBeInTheDocument()
    expect(screen.queryByText('a1.mp3')).toBeNull()
  })

  it('offers the files the bot shared, not the ones it only wrote, and none in a room', () => {
    const step = (name: string, path: string, toolId: string) => ({
      args: { content: '# Plan', path },
      durationS: 0,
      name,
      result: null,
      startedAt: 0,
      status: 'ok' as const,
      toolId
    })

    const wrote = message({
      text: 'I drafted it.',
      toolCalls: [
        step('write', '/work/make_plan.py', 'w1'),
        step('write', '/work/plan.md', 'w2'),
        step('hexbot_share_file', '/work/plan.md', 's')
      ]
    })

    const onFile = vi.fn()

    const { unmount } = render(
      <MessageRow message={wrote} onFile={onFile} onImage={() => {}} onRetry={() => {}} />
    )

    expect(screen.queryByRole('button', { name: 'Open make_plan.py beside the chat' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open plan.md beside the chat' }))
    expect(onFile).toHaveBeenCalledWith({
      mime: 'text/markdown',
      name: 'plan.md',
      path: '/work/plan.md'
    })
    unmount()

    render(<MessageRow message={wrote} onImage={() => {}} onRetry={() => {}} />)
    expect(screen.queryByRole('button', { name: 'Open plan.md beside the chat' })).toBeNull()
  })
})
