import { settledCard } from './settled-cards'

const draft = {
  action: 'draft',
  body: 'Dear Admissions Team,',
  subject: 'Report cards'
}

// As the daemon stores it after the user added a recipient and pressed Send.
const sent = {
  account: 'microsoft',
  body: 'Dear Admissions Team,',
  cc: [],
  id: 'AQMk',
  note: 'The user sent this, as shown, after any changes they made.',
  sent: true,
  subject: 'Report cards',
  to: ['admission@example.com']
}

describe('settled cards', () => {
  it('brings back a sent draft card with the email as it went', () => {
    const card = settledCard({
      args: JSON.stringify(draft),
      name: 'hexbot_mail',
      result: JSON.stringify(sent),
      status: 'ok'
    })

    expect(card).toEqual({
      decision: 'once',
      form: {
        bcc: [],
        body: 'Dear Admissions Team,',
        cc: [],
        from: '',
        kind: 'email_draft',
        reply_to: null,
        service: 'microsoft',
        service_name: 'Outlook',
        subject: 'Report cards',
        to: ['admission@example.com']
      },
      outcome: {
        draft: {
          bcc: [],
          body: 'Dear Admissions Team,',
          cc: [],
          reply_to: null,
          subject: 'Report cards',
          to: ['admission@example.com']
        },
        mail_action: 'send'
      }
    })
  })

  it('never claims a Bcc the stored result does not keep', () => {
    const card = settledCard({
      args: { ...draft, bcc: ['draft-only@example.com'] },
      name: 'hexbot_mail',
      result: JSON.stringify(sent),
      status: 'ok'
    })

    expect(card?.outcome?.draft.bcc).toEqual([])
  })

  it('reads a live result, whose details hold the tool output', () => {
    const card = settledCard({
      args: draft,
      name: 'hexbot_mail',
      result: {
        content: [{ text: JSON.stringify({ ...sent, sent: undefined, saved_to_drafts: true }) }],
        details: { ...sent, account: 'google', sent: undefined, saved_to_drafts: true }
      },
      status: 'ok'
    })

    expect(card).toMatchObject({
      form: { service: 'google', service_name: 'Gmail' },
      outcome: { mail_action: 'save' }
    })
  })

  it('shows a closed card as not sent, and nothing for a call that failed before a card', () => {
    const failed = (result: unknown) =>
      settledCard({ args: draft, name: 'hexbot_mail', result, status: 'error' })

    expect(
      failed(
        'The user closed the draft without sending it. Ask what they would like to change, or leave it.'
      )
    ).toMatchObject({
      decision: 'deny',
      form: { service: 'imap', subject: 'Report cards', to: [] }
    })
    expect(
      failed({ error: 'The user closed the draft without sending it.', result: null })
    ).toMatchObject({ decision: 'deny' })
    expect(failed('Nobody can answer a draft card here.')).toBeNull()
    expect(
      settledCard({ args: { action: 'search' }, name: 'hexbot_mail', result: '{}', status: 'ok' })
    ).toBeNull()
    expect(
      settledCard({ args: draft, name: 'hexbot_mail', result: null, status: 'running' })
    ).toBeNull()
  })

  it('brings back a sign-in card, saved or closed', () => {
    const args = { action: 'ask', title: 'PowerSchool', url: 'https://ps.example.org/login' }

    expect(
      settledCard({
        args,
        name: 'hexbot_passwords',
        result: JSON.stringify({
          id: 'l1',
          site: 'ps.example.org',
          title: 'PowerSchool',
          username: 'alex'
        }),
        status: 'ok'
      })
    ).toEqual({
      decision: 'once',
      form: {
        kind: 'sign_in',
        site: 'ps.example.org',
        title: 'PowerSchool',
        url: 'https://ps.example.org/login',
        username: 'alex'
      }
    })
    expect(
      settledCard({
        args,
        name: 'hexbot_passwords',
        result: 'The user closed the sign-in card. Ask what they would like to do instead.',
        status: 'error'
      })
    ).toMatchObject({ decision: 'deny', form: { site: 'ps.example.org', title: 'PowerSchool' } })
    expect(
      settledCard({
        args: { action: 'list' },
        name: 'hexbot_passwords',
        result: '{}',
        status: 'ok'
      })
    ).toBeNull()
    // Named as the daemon names a site: no www., no port.
    expect(
      settledCard({
        args: { action: 'ask', url: 'https://WWW.Example.com:8443/login' },
        name: 'hexbot_passwords',
        result: 'The user closed the sign-in card. Ask what they would like to do instead.',
        status: 'error'
      })?.form
    ).toMatchObject({ site: 'example.com', title: 'example.com' })
    // Filled in, then saving it failed: the card stays, saying so.
    expect(
      settledCard({
        args,
        name: 'hexbot_passwords',
        result: "The user agreed on the card, but it didn't work: The vault is locked.",
        status: 'error'
      })
    ).toMatchObject({ decision: 'once', failed: true, form: { site: 'ps.example.org' } })
    // Asked by a saved login's id alone and closed: the vault named it, not the call.
    expect(
      settledCard({
        args: { action: 'ask', id: 'l1' },
        name: 'hexbot_passwords',
        result: 'The user closed the sign-in card. Ask what they would like to do instead.',
        status: 'error'
      })
    ).toEqual({ decision: 'deny', form: { kind: 'sign_in', site: '', title: 'Sign-in' } })
  })

  it("brings back the vault's sign-in and key cards", () => {
    expect(
      settledCard({
        args: { action: 'ask', title: 'PowerSchool', url: 'https://ps.example.org/login' },
        name: 'hexbot_vault',
        result: JSON.stringify({
          id: 'l1',
          site: 'ps.example.org',
          title: 'PowerSchool',
          type: 'login',
          username: 'alex'
        }),
        status: 'ok'
      })
    ).toMatchObject({
      decision: 'once',
      form: { kind: 'sign_in', site: 'ps.example.org', username: 'alex' }
    })
    expect(
      settledCard({
        args: {
          action: 'ask',
          title: 'OpenAI',
          type: 'api_key',
          url: 'https://platform.openai.com'
        },
        name: 'hexbot_vault',
        result: JSON.stringify({
          id: 'k1',
          site: 'platform.openai.com',
          title: 'OpenAI',
          type: 'api_key',
          variable: 'OPENAI_API_KEY'
        }),
        status: 'ok'
      })
    ).toEqual({
      decision: 'once',
      form: {
        kind: 'vault_secret',
        site: 'platform.openai.com',
        title: 'OpenAI',
        type: 'api_key',
        url: 'https://platform.openai.com',
        variable: 'OPENAI_API_KEY'
      }
    })
    // Asked by an SSH key's id alone and closed: its words say which card it was.
    expect(
      settledCard({
        args: { action: 'ask', id: 's1' },
        name: 'hexbot_vault',
        result: 'The user closed the SSH key card. Ask what they would like to do instead.',
        status: 'error'
      })
    ).toEqual({
      decision: 'deny',
      form: { kind: 'vault_secret', title: 'SSH key', type: 'ssh_key' }
    })
    // Asked by id with another type named: the daemon used the item's.
    expect(
      settledCard({
        args: { action: 'ask', id: 's1', type: 'login' },
        name: 'hexbot_vault',
        result: 'The user closed the SSH key card. Ask what they would like to do instead.',
        status: 'error'
      })
    ).toMatchObject({ decision: 'deny', form: { kind: 'vault_secret', type: 'ssh_key' } })
    // And the other way: a login asked by id with a key type named.
    const askedAsKey = { action: 'ask', id: 'l1', type: 'api_key', url: 'https://example.com' }
    expect(
      settledCard({
        args: askedAsKey,
        name: 'hexbot_vault',
        result: 'The user closed the sign-in card. Ask what they would like to do instead.',
        status: 'error'
      })
    ).toMatchObject({ decision: 'deny', form: { site: 'example.com' } })
    expect(
      settledCard({
        args: askedAsKey,
        name: 'hexbot_vault',
        result: JSON.stringify({ id: 'l1', site: 'example.com', title: 'Example', type: 'login' }),
        status: 'ok'
      })?.form
    ).not.toMatchObject({ kind: 'vault_secret' })
    expect(
      settledCard({
        args: askedAsKey,
        name: 'hexbot_vault',
        result:
          "The user agreed on the card, but it didn't work: Your vault changed in another app just now. Try again.",
        status: 'error'
      })
    ).toMatchObject({ failed: true, form: { site: 'example.com' } })
    expect(
      settledCard({
        args: { action: 'ask', title: 'GitHub', type: 'ssh_key', host: 'git@github.com' },
        name: 'hexbot_vault',
        result:
          "The user agreed on the card, but it didn't work: That isn't an OpenSSH private key.",
        status: 'error'
      })
    ).toMatchObject({
      decision: 'once',
      failed: true,
      form: { host: 'git@github.com', type: 'ssh_key' }
    })
    // Asked again by id alone, then saving failed: still the key card.
    expect(
      settledCard({
        args: { action: 'ask', id: 'k1' },
        name: 'hexbot_vault',
        result: "The user agreed on the card, but it didn't work: API key: That key is too long.",
        status: 'error'
      })?.form
    ).toMatchObject({ kind: 'vault_secret', type: 'api_key' })
    expect(
      settledCard({ args: { action: 'list' }, name: 'hexbot_vault', result: '{}', status: 'ok' })
    ).toBeNull()
  })

  it('brings back a plugin card, by its name or one read from its id', () => {
    const plugin = (args: object, result: unknown, status: 'error' | 'ok' = 'ok') =>
      settledCard({ args, name: 'hexbot_plugins', result, status })

    expect(
      plugin(
        { action: 'setup', id: 'connector:notion' },
        '{"name":"Notion","note":"Set up. Try it now.","plugin":"connector:notion","ready":true}'
      )
    ).toMatchObject({
      decision: 'once',
      form: { action: 'setup', id: 'connector:notion', kind: 'plugin', name: 'Notion' }
    })
    // From before results named the plugin.
    expect(
      plugin({ action: 'enable', id: 'connector:web_search' }, '{"plugin":"connector:web_search"}')
    ).toMatchObject({ form: { name: 'Web search' } })
    expect(
      plugin(
        { action: 'install', description: 'GitHub issues', name: 'github' },
        'The user said no. Leave it, and ask what they would like instead.',
        'error'
      )
    ).toMatchObject({
      decision: 'deny',
      form: {
        action: 'install',
        description: 'GitHub issues',
        id: 'package:github',
        name: 'github'
      }
    })
    expect(
      plugin(
        { action: 'enable', id: 'skill:pdf' },
        '{"note":"Already on.","on":true,"plugin":"skill:pdf"}'
      )
    ).toBeNull()
    const batch = { action: 'disable', id: 'skill:pdf', bots: ['fox', 'owl'] }
    expect(plugin(batch, { plugin: 'skill:pdf', bots: ['fox'], declined: ['owl'] })).toMatchObject({
      decision: 'once',
      form: { action: 'disable', bot: 'fox' }
    })
    expect(plugin(batch, 'The user said no.', 'error')).toMatchObject({ decision: 'deny' })
    expect(
      plugin(batch, "The user agreed on the card, but it didn't work: stopped", 'error')
    ).toMatchObject({ failed: true })
    expect(plugin(batch, { plugin: 'skill:pdf', note: 'Already off.' })).toBeNull()
    expect(plugin({ action: 'disable', id: 'skill:pdf' }, { plugin: 'skill:pdf' })).toBeNull()
    expect(plugin({ action: 'list' }, '{"plugins":[]}')).toBeNull()
    // Agreed on, then the install failed: the card stays, saying so.
    expect(
      plugin(
        { action: 'install', name: 'echo' },
        "The user agreed on the card, but it didn't work: The package echo is already installed.",
        'error'
      )
    ).toMatchObject({ decision: 'once', failed: true, form: { id: 'package:echo' } })
    // A failure before any card showed brings none back.
    expect(
      plugin(
        { action: 'enable', id: 'connector:google_calendar' },
        'Connect Google Calendar in Settings, Plugins, Google Calendar, Connect.',
        'error'
      )
    ).toBeNull()
  })

  it('brings back a Messages card, sent or closed', () => {
    const args = { action: 'draft', chat: 'iMessage;-;+6421000000', text: 'Running late' }

    const sent = settledCard({
      args,
      name: 'hexbot_messages',
      result: JSON.stringify({ chat: args.chat, sent: true, text: 'Running 10 minutes late', to: 'Ana' }),
      status: 'ok'
    })

    expect(sent).toMatchObject({
      decision: 'once',
      form: { body: 'Running 10 minutes late', chat: args.chat, service: 'messages', service_name: 'Messages', to: ['Ana'] },
      outcome: { mail_action: 'send' }
    })

    const closed = settledCard({
      args,
      name: 'hexbot_messages',
      result: { error: 'The user closed the message without sending it. Ask what they would like to change, or leave it.' },
      status: 'error'
    })

    expect(closed).toMatchObject({ decision: 'deny', form: { body: 'Running late', service: 'messages' } })
    // Reading conversations shows no card.
    expect(settledCard({ args: { action: 'chats' }, name: 'hexbot_messages', result: '{}', status: 'ok' })).toBeNull()

    // Mail on a Mac comes back as Apple Mail.
    const mac = settledCard({
      args: { account: 'mac', action: 'draft', body: 'Friday?', subject: 'Lunch', to: ['ana@example.com'] },
      name: 'hexbot_mail',
      result: JSON.stringify({ account: 'mac', body: 'Friday?', saved_to_drafts: true, subject: 'Lunch', to: ['ana@example.com'] }),
      status: 'ok'
    })

    expect(mac).toMatchObject({ form: { service: 'mac', service_name: 'Apple Mail' }, outcome: { mail_action: 'save' } })
  })
})
