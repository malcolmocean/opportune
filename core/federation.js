import { createPublicKey, createPrivateKey, sign, verify, createHash, randomBytes } from 'node:crypto'
import { capabilities } from './plugins.js'
import { log } from './log.js'
const L = log('fed')

// Signed requests between nodes. Each person has an ed25519 keypair; a request is
// signed by the person it's "from". Transport privacy is TLS's job; we only sign.
const canon = ({ method, path, ts, nonce, body }) => `${method.toUpperCase()}\n${path}\n${ts}\n${nonce}\n${createHash('sha256').update(body || '').digest('hex')}`

export function makeFederation(db, ctx) {
  const F = {
    wellKnown() {
      return { node: ctx.people.nodeUrl, protocol: 'opportune/0.1', capabilities: capabilities(ctx.plugins), repo: 'https://github.com/malcolmocean/opportune' }
    },
    signHeaders(person, method, path, body) {
      const ts = String(Date.now()), nonce = randomBytes(8).toString('hex')
      const key = createPrivateKey({ key: Buffer.from(person.privkey, 'base64'), format: 'der', type: 'pkcs8' })
      const sig = sign(null, Buffer.from(canon({ method, path, ts, nonce, body })), key).toString('base64')
      return { 'content-type': 'application/json', 'x-opportune-from': person.id, 'x-opportune-node': ctx.people.nodeUrl, 'x-opportune-ts': ts, 'x-opportune-nonce': nonce, 'x-opportune-sig': sig }
    },
    // Express middleware: verifies the signature against the stored pubkey of the sender.
    verify(req, res, next) {
      const from = req.get('x-opportune-from'), ts = req.get('x-opportune-ts'), nonce = req.get('x-opportune-nonce'), sig = req.get('x-opportune-sig')
      if (!from || !ts || !nonce || !sig) return res.status(401).json({ error: 'unsigned' })
      if (Math.abs(Date.now() - Number(ts)) > 5 * 60e3) return res.status(401).json({ error: 'stale' })
      const person = ctx.people.get(from)
      if (!person?.pubkey) return res.status(401).json({ error: 'unknown sender' })
      const key = createPublicKey({ key: Buffer.from(person.pubkey, 'base64'), format: 'der', type: 'spki' })
      const ok = verify(null, Buffer.from(canon({ method: req.method, path: req.path, ts, nonce, body: req.rawBody })), key, Buffer.from(sig, 'base64'))
      if (!ok) return res.status(401).json({ error: 'bad signature' })
      const nk = `nonce:${from}:${nonce}`
      if (db.kvGet(nk)) return res.status(401).json({ error: 'replay' })
      db.kvSet(nk, Number(ts))
      if (Math.random() < 0.02) db.run(`delete from kv where k like 'nonce:%' and cast(v as integer) < ?`, Date.now() - 10 * 60e3)
      req.fromPerson = person
      next()
    },
    async post(fromPerson, nodeUrl, path, payload) {
      const body = JSON.stringify(payload)
      const r = await fetch(nodeUrl + path, { method: 'POST', headers: F.signHeaders(fromPerson, 'POST', path, body), body })
      if (!r.ok) throw new Error(`${nodeUrl}${path} → ${r.status}`)
      return r.json()
    },
    async ask(remotePerson, { from, kind, text, window, context }) {
      const me = ctx.people.get(from)
      try {
        const ans = await F.post(me, remotePerson.node_url, '/q', { to: remotePerson.id, kind, text, window, context })
        if (ans.answer === 'unsupported' && ans.suggest) {
          // self-transcendence: tell THEIR node what would have made this answerable; it decides whether to nudge them
          F.post(me, remotePerson.node_url, '/suggest', { to: remotePerson.id, ...ans.suggest, kind, why: `${me.display_name}'s agent asked about ${kind}` }).catch(e => L.warn('suggest failed', e.message))
        }
        return ans
      } catch (e) { L.warn('remote ask failed', e.message); return { answer: 'unsupported', reason: e.message } }
    },
    async deliverNudge(remotePerson, nudge, { from = null } = {}) {
      // Nudge to someone on another node: their node renders it through their channels.
      // Signed by `from` (the local person it's on behalf of) when given; else any local person as node identity.
      const sender = from && ctx.people.get(typeof from === 'string' ? from : from.id)
      const me = sender && !sender.remote && sender.privkey ? sender : ctx.people.all().find(p => !p.remote)
      return F.post(me, remotePerson.node_url, '/nudge', { to: remotePerson.id, ...nudge })
    },
    // "Delete my account" (core/erase.js): tell each node where this person has a friend that they are gone, so it
    // erases its copy (POST /gone, signed by the person: call it before their key is deleted). One request per node.
    // Best effort, 8 s each, no retry: a node that is down or older than /gone keeps its copy. → [{ node, ok, error? }]
    async tellGone(person) {
      const nodes = [...new Set(db.all(`select distinct p.node_url from people p join relationships r on (r.from_id = p.id and r.to_id = ?) or (r.to_id = p.id and r.from_id = ?) where p.remote = 1`, person.id, person.id).map(r => r.node_url))]
      const out = []
      for (const node of nodes) {
        const body = JSON.stringify({ id: person.id })
        try {
          const r = await fetch(`${node}/gone`, { method: 'POST', headers: F.signHeaders(person, 'POST', '/gone', body), body, signal: AbortSignal.timeout(8000) })
          if (!r.ok) throw new Error(`${r.status}`)
          out.push({ node, ok: true })
        } catch (e) { L.warn(`${node}/gone failed: ${e.message}`); out.push({ node, ok: false, error: e.message }) }
      }
      return out
    },
    // Accepting an invite across nodes: joiner's node calls inviter's node.
    async acceptRemoteInvite(joiner, inviteUrl) {
      const u = new URL(inviteUrl), code = u.pathname.split('/').pop(), nodeUrl = u.origin
      const info = await fetch(`${nodeUrl}/.well-known/opportune`).then(r => r.json())
      const body = JSON.stringify({ code, joiner: { id: joiner.id, displayName: joiner.display_name, pubkey: joiner.pubkey, nodeUrl: ctx.people.nodeUrl } })
      const r = await fetch(`${nodeUrl}/friend/accept`, { method: 'POST', headers: F.signHeaders(joiner, 'POST', '/friend/accept', body), body }).then(r => r.json())
      if (r.error) throw new Error(r.error)
      // store inviter as a remote person
      if (!ctx.people.get(r.inviter.id)) ctx.people.create({ id: r.inviter.id, displayName: r.inviter.displayName, remote: true, nodeUrl, pubkey: r.inviter.pubkey })
      // connection is mutual; the joiner's edge lands in the joiner's default circle. The inviter's circles live on
      // the inviter's node only: nothing about them crosses federation.
      ctx.people.setRel(joiner.id, r.inviter.id, { tier: r.tier })
      ctx.people.setRel(r.inviter.id, joiner.id, { tier: r.tier })
      return { inviter: ctx.people.get(r.inviter.id), capabilities: info.capabilities }
    },
    // Inviter's node side of the above.
    acceptIncoming({ code, joiner }) {
      const inv = ctx.people.peekInvite(code)
      if (!inv) return { error: 'invalid or used invite' }
      if (!joiner?.id || !joiner.pubkey) return { error: 'joiner id and pubkey required' }
      const existing = ctx.people.get(joiner.id)
      if (existing && (!existing.remote || existing.pubkey !== joiner.pubkey)) return { error: 'id taken' }   // a local person, or a remote one with another key
      if (!existing) ctx.people.create({ id: joiner.id, displayName: joiner.displayName, remote: true, nodeUrl: joiner.nodeUrl, pubkey: joiner.pubkey })
      const inviter = ctx.people.acceptInvite(code, joiner.id)
      return { inviter: { id: inviter.id, displayName: inviter.display_name, pubkey: inviter.pubkey }, tier: inv.tier }
    },
  }
  return F
}
