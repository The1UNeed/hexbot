import { plainError } from './plain-error'

/** The button that goes to each fix. */
export const FIX_LABELS = { model: 'Change model', providers: 'Open Providers' } as const

/** A stopped turn's error as a heading and one line on what to do. */
export interface ExplainedError {
  title: string
  detail: string
  /** Where the fix is: the bot's model, or Settings, Providers. */
  fix?: 'model' | 'providers'
}

const has = (text: string, ...patterns: RegExp[]) => patterns.some(pattern => pattern.test(text))

/** An HTTP status the provider answered with: at the start, or after "status" or "code". */
const status = (...codes: number[]) =>
  new RegExp(`(^|\\b(status|code|http)\\W{0,3})(${codes.join('|')})\\b`)

const sentence = (text: string) => {
  const trimmed = text.trim()

  return trimmed && !/[.!?]$/.test(trimmed) ? `${trimmed}.` : trimmed
}

/**
 * Why `bot`'s turn stopped, in plain words. Providers answer with a status and
 * their own wording (`400 {"error":{"message":"The requested model is not
 * supported."}}`); the common failures get a heading that says what happened
 * and a detail that says what to change. Anything else keeps the provider's
 * message under "couldn't finish".
 */
export function explainError(text: string, bot: string): ExplainedError {
  const raw = text.trim()
  const plain = plainError(raw)
  const lower = raw.toLowerCase()

  if (
    has(
      lower,
      /model[^.]*\b(not supported|not found|does not exist|doesn't exist|unavailable|not available|unknown)\b/,
      /\b(unknown|invalid|unsupported) model\b/,
      /\bmodel_not_found\b/
    )
  ) {
    return {
      detail: `Its provider doesn't offer this model. Choose another in ${bot}'s settings, Model.`,
      fix: 'model',
      title: `${bot}'s model isn't available`
    }
  }

  if (
    has(
      lower,
      status(401, 403),
      /\bunauthori[sz]ed\b/,
      /\b(invalid|incorrect|missing) (api )?key\b/,
      /\bauthentication\b/,
      /\bpermission denied\b/
    )
  ) {
    return {
      detail: 'The provider refused its key or sign-in. Check it in Settings, Providers.',
      fix: 'providers',
      title: `${bot} can't sign in to its provider`
    }
  }

  if (has(lower, status(429), /rate.?limit/, /usage limit/, /quota/, /too many requests/)) {
    return {
      detail: `${sentence(plain)} Try again later, or choose another model.`.trim(),
      title: `${bot} reached a usage limit`
    }
  }

  if (has(lower, status(500, 502, 503, 504, 529), /\boverloaded\b/, /\bservice unavailable\b/)) {
    return {
      detail: 'The provider had a problem on its side. Try again in a moment.',
      title: `${bot}'s provider is busy`
    }
  }

  if (
    has(
      lower,
      /\b(econnrefused|econnreset|enotfound|etimedout)\b/,
      /fetch failed/,
      /network error/,
      /timed? ?out/
    )
  ) {
    return {
      detail: "The daemon couldn't reach the provider. Check its internet connection and try again.",
      title: `${bot} couldn't reach its provider`
    }
  }

  return { detail: plain, title: `${bot} couldn't finish` }
}
