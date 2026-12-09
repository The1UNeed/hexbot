import { describe, expect, it } from 'vitest'

import { explainError } from './explain-error'

describe('explainError', () => {
  it('says a model the provider does not offer, and where to change it', () => {
    expect(
      explainError(
        '400 {"error":{"message":"The requested model is not supported.","code":"model_not_supported"}}',
        'Owl'
      )
    ).toEqual({
      detail: "Its provider doesn't offer this model. Choose another in Owl's settings, Model.",
      fix: 'model',
      title: "Owl's model isn't available"
    })
  })

  it('sends a refused key to Providers', () => {
    expect(explainError('401 {"error":{"message":"Invalid API key"}}', 'Owl').title).toBe(
      "Owl can't sign in to its provider"
    )
  })

  it('keeps the provider’s words for a usage limit', () => {
    expect(explainError('Codex error: The usage limit has been reached', 'English')).toEqual({
      detail: 'Codex error: The usage limit has been reached. Try again later, or choose another model.',
      title: 'English reached a usage limit'
    })
  })

  it('calls an overloaded provider busy', () => {
    expect(explainError('529 {"type":"error","error":{"type":"overloaded_error"}}', 'Fox').title).toBe(
      "Fox's provider is busy"
    )
  })

  it('names a network failure', () => {
    expect(explainError('fetch failed', 'Fox').title).toBe("Fox couldn't reach its provider")
  })

  it('keeps anything else as the provider said it', () => {
    expect(explainError('The tool crashed', 'Fox')).toEqual({
      detail: 'The tool crashed',
      title: "Fox couldn't finish"
    })
  })
})

describe('explainError statuses', () => {
  it('reads a status only where providers put it', () => {
    expect(explainError('Request failed with status code 503', 'Fox').title).toBe("Fox's provider is busy")
    expect(explainError('The reply passed 500 tokens', 'Fox').title).toBe("Fox couldn't finish")
  })
})
