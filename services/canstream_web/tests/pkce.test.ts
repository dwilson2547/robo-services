import { expect, it } from 'vitest'

import { base64url, challengeOf, randomString } from '../src/auth/pkce'

it('derives the S256 challenge of RFC 7636 appendix B', async () => {
  expect(await challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
})

it('makes URL-safe random strings of the asked strength', () => {
  const v = randomString(48)
  expect(v).toMatch(/^[A-Za-z0-9_-]{64}$/)
  expect(randomString(48)).not.toBe(v)
  expect(base64url(new Uint8Array([251, 255]))).toBe('-_8')
})
