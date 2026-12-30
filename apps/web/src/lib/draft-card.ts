/**
 * What a draft card shares between the web and mobile apps: the edits a user
 * made to a card still waiting, kept while they look away, its icon, and how
 * a failed answer is worded.
 */
import type { EmailDraftAnswer, EmailDraftForm, MailSender, MailService } from './types'

export type UnsentDraft = Partial<Record<'bcc' | 'body' | 'cc' | 'subject' | 'to', string>> & {
  account?: MailService
}

export const unsentDrafts = new Map<string, UnsentDraft>()

/** The mailbox a draft goes from: the one the user chose, or the card's own. */
export function draftSender(form: EmailDraftForm, account?: MailService): MailSender {
  return form.senders?.find(sender => sender.service === account) ?? form
}

/** How a draft card names a mailbox: its address, or its name when it has none. */
export const senderLabel = (sender: MailSender) => sender.from || sender.service_name

/** The same for a screen reader, which can't see the icon: two mailboxes can share an address. */
export const senderName = (sender: MailSender) =>
  sender.from ? `${sender.from}, ${sender.service_name}` : sender.service_name

/** Said on a reply the user moved to another mailbox, which doesn't have its thread. */
export const NEW_THREAD = 'This will go out as a new email, not as a reply in the thread.'

/** A draft card's answer as the daemon tells every app, or none when it holds no email. */
export function draftOutcome(answer: {
  draft?: unknown
  mail_account?: unknown
  mail_action?: unknown
}): EmailDraftAnswer | undefined {
  const { draft, mail_account: account, mail_action: action } = answer

  return (action === 'send' || action === 'save') && draft && typeof draft === 'object'
    ? {
        draft: draft as EmailDraftAnswer['draft'],
        mail_action: action,
        ...(typeof account === 'string' && { mail_account: account as MailService })
      }
    : undefined
}

/** A message card's title: who it goes to, when that is known. */
export function messageTitle(to: string[]): string {
  const names = to.join(', ')

  return names ? `Message to ${names}` : 'Message'
}

/** The icon a draft card shows for the mailbox it goes from. */
export function draftIcon(service: MailService) {
  return service === 'google'
    ? 'gmail'
    : service === 'microsoft'
      ? 'microsoftoutlook'
      : service === 'messages'
        ? 'applemessages'
        : service === 'mac'
          ? 'applemail'
          : 'glyph:mail'
}

/** The card settled or expired, here or on another app: its edits go. */
export function forgetUnsentDraft(requestId: string) {
  unsentDrafts.delete(requestId)
}

/**
 * A failed send or save, worded for the user. A request the app gave up
 * waiting for may still have gone out, so it says where to look.
 */
export function draftAnswerError(text: string, action: 'deny' | 'save' | 'send', service: string) {
  if (!text.startsWith('request timed out') || action === 'deny') {
    return text || 'Could not send it. Try again.'
  }

  if (service.startsWith('Messages')) {
    return `${service} is taking a while. Look in Messages before you send it again.`
  }

  return action === 'save'
    ? `${service} is taking a while. Look in Drafts before you save it again.`
    : `${service} is taking a while. Look in Sent before you send it again.`
}
