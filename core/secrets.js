import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto'

// Secrets at rest (OAuth refresh tokens, pasted service tokens): AES-256-GCM under TOKEN_KEY.
// TOKEN_KEY is 32 random bytes in base64 (`openssl rand -base64 32`); any other string is hashed to 32 bytes.
// Sealed form: 'v1:' + base64url(iv | tag | ciphertext). No TOKEN_KEY → seal() throws; callers say "not set up".

const keyOf = env => {
  const k = String(env?.TOKEN_KEY || '').trim()
  if (!k) return null
  const b = Buffer.from(k, 'base64')
  return b.length === 32 ? b : createHash('sha256').update(k).digest()
}

export const canSeal = env => !!keyOf(env)

export function seal(env, plain) {
  const key = keyOf(env)
  if (!key) throw new Error('TOKEN_KEY is not set')
  if (plain == null) return null
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()])
  return `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url')}`
}

export function open(env, sealed) {
  if (sealed == null) return null
  const key = keyOf(env)
  if (!key) throw new Error('TOKEN_KEY is not set')
  if (!String(sealed).startsWith('v1:')) throw new Error('not a sealed value')
  const b = Buffer.from(String(sealed).slice(3), 'base64url')
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12))
  d.setAuthTag(b.subarray(12, 28))
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')
}
