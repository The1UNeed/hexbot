import { describe, it, expect } from 'vitest'
import { normalizeOrigin, parsePairing, pairingQr, parseConnectCallback } from './links'
describe('connection input', () => {
  it('preserves HTTPS, handles IPv6, and adds the default daemon port to bare hosts', () => {
    expect(normalizeOrigin(' 192.168.1.12 ')).toBe('http://192.168.1.12:9119')
    expect(normalizeOrigin('https://bot.example')).toBe('https://bot.example')
    expect(normalizeOrigin('[::1]:9222')).toBe('http://[::1]:9222')
    for (const input of [
      'file:///tmp',
      'javascript://x',
      'https://user:pass@host',
      'https://host/path',
      'https://host?token=secret'
    ])
      expect(() => normalizeOrigin(input)).toThrow()
  })
  it('reads daemon QR links and one-time browser sign-in links without consuming them', () => {
    expect(parsePairing('hexbot://pair?host=192.168.1.2&port=9119#code=ABCD-EFGH')).toEqual({
      origin: 'http://192.168.1.2:9119',
      code: 'ABCD-EFGH'
    })
    expect(parsePairing('http://localhost:9222/login?code=ABCD-EFGH')).toEqual({
      origin: 'http://localhost:9222',
      code: 'ABCD-EFGH'
    })
    expect(() => parsePairing('hexbot://pair?host=host&port=90000#code=code')).toThrow()
    expect(() => parsePairing('hexbot://pair?host=host&port=9119')).toThrow()
    expect(parsePairing('https://hexbot.app')).toBeNull()
  })
  it('accepts QR codes from the terminal, desktop, and the Hexbot pairing page', () => {
    for (const prefix of ['hexbot://pair', 'https://hexbot.app/pair', 'https://hexbot.app/pair/']) {
      const link = `${prefix}?host=HexbotOS.local&port=9119#code=ABCD-EFGH`
      expect(pairingQr(link)).toBe(link)
      expect(parsePairing(link)).toEqual({
        origin: 'http://hexbotos.local:9119',
        code: 'ABCD-EFGH'
      })
    }
  })
  it('ignores other camera data, malformed hosts, and browser or account sign-in links', () => {
    for (const link of [
      'unrelated text',
      'hexbot://connect?state=123#session=secret',
      'https://example.org/login?code=ABCD-EFGH',
      'https://example.org/pair?host=owl#code=ABCD-EFGH',
      'hexbot://pair?host=owl&port=0#code=ABCD-EFGH',
      'hexbot://pair?host=owl%2F&port=80#code=ABCD-EFGH',
      'hexbot://pair?host=owl%3A9912&port=80#code=ABCD-EFGH',
      'hexbot://pair?host=owl',
      'hexbot://pair?host=owl#code=123'
    ])
      expect(pairingQr(link)).toBeNull()
  })
  it('accepts only a matching Connect callback with a fragment token', () => {
    expect(parseConnectCallback('hexbot://connect?state=abc#session=hxc_123', 'abc')).toBe(
      'hxc_123'
    )
    for (const url of [
      'hexbot://connect?state=wrong#session=secret',
      'https://connect?state=abc#session=secret',
      'hexbot://pair?state=abc#session=secret',
      'hexbot://connect?state=abc&session=secret'
    ])
      expect(() => parseConnectCallback(url, 'abc')).toThrow()
  })
})
