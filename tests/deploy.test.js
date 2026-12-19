// deploy/deploy.sh --staging: a second node on the same box that never touches production. ssh and rsync are stand-ins
// on PATH that write down what they were asked to do; nothing leaves this machine. Also deploy/staging-env.sh (the
// .env overlay) and deploy/staging.env (what staging turns off). deploy.sh ships what is committed, so the staging
// test reads deploy/staging.env from git HEAD, not from the working tree.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname
const PROD_ENV = ['# production', 'NODE_URL=https://opportune.club', 'PORT=3400', 'DB_PATH=/opt/opportune/data/opportune.db', 'TELEGRAM_BOT_TOKEN=123:prod-bot', 'FIREBASE_SERVICE_ACCOUNT_JSON=\'{"private_key":"-----BEGIN\\nKEY"}\'',
  'WHATSAPP_TOKEN=wa-token', 'WHATSAPP_TEMPLATE=opportune_nudge', 'GOOGLE_CLIENT_ID=cid.apps.googleusercontent.com', 'GOOGLE_CLIENT_SECRET=s3cret', 'TOKEN_KEY=k=', 'ANTHROPIC_API_KEY=sk-x', ''].join('\n')
const envOf = text => Object.fromEntries(text.split('\n').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))

// Run deploy.sh with stand-in ssh and rsync. → { out, rsync: [args], remote: the script sent over ssh, env: the .env that would be shipped }
function deploy(args) {
  const dir = mkdtempSync(join(tmpdir(), 'opp-deploy-'))
  try {
    writeFileSync(join(dir, 'prod.env'), PROD_ENV)
    writeFileSync(join(dir, 'rsync'), `#!/bin/bash\nprintf '%s\\n' "$@" > "${dir}/rsync.args"\nfor a in "$@"; do [ -f "$a.env" ] && cp "$a.env" "${dir}/shipped.env"; done\nexit 0\n`)
    writeFileSync(join(dir, 'ssh'), `#!/bin/bash\nprintf '%s\\n' "$@" > "${dir}/ssh.args"\ncat > "${dir}/remote.sh"\n`)
    chmodSync(join(dir, 'rsync'), 0o755); chmodSync(join(dir, 'ssh'), 0o755)
    const out = execFileSync('bash', [join(ROOT, 'deploy/deploy.sh'), ...args], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ENV_FILE: join(dir, 'prod.env') }, encoding: 'utf8' })
    return { out, rsync: readFileSync(join(dir, 'rsync.args'), 'utf8').trim().split('\n'), remote: readFileSync(join(dir, 'remote.sh'), 'utf8'), env: envOf(readFileSync(join(dir, 'shipped.env'), 'utf8')) }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('staging-env.sh: a later file replaces a key, an empty value stays empty, comments go, a bad line stops it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'opp-env-'))
  try {
    writeFileSync(join(dir, 'a'), '# c\nA=1\nB=two words\nC=\'{"x":"y=z"}\'\n\n')
    writeFileSync(join(dir, 'b'), 'B=\nD=4\n')
    const out = execFileSync('bash', [join(ROOT, 'deploy/staging-env.sh'), join(dir, 'a'), join(dir, 'b')], { encoding: 'utf8' })
    assert.equal(out, 'A=1\nB=\nC=\'{"x":"y=z"}\'\nD=4\n')
    writeFileSync(join(dir, 'bad'), 'A=1\n  continued line\n')
    assert.throws(() => execFileSync('bash', [join(ROOT, 'deploy/staging-env.sh'), join(dir, 'bad')], { encoding: 'utf8', stdio: 'pipe' }), /not KEY=value/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('--staging: its own directory, unit, port, URL and database; Telegram and push are off; production is not touched', () => {
  const { out, rsync, remote, env } = deploy(['--staging', '203.0.113.9'])
  assert.match(out, /STAGING/)
  assert.equal(rsync.at(-1), 'root@203.0.113.9:/opt/opportune-staging/')
  assert.ok(rsync.includes('data/'), 'the database on the box is never overwritten or deleted')
  // the .env that ships: production's, with staging's own values on top
  assert.equal(env.NODE_URL, 'https://staging.opportune.club')
  assert.equal(env.PORT, '3401')
  assert.equal(env.DB_PATH, './data/opportune.db', 'never production\'s database, whatever production\'s DB_PATH is')
  for (const k of ['TELEGRAM_BOT_TOKEN', 'FIREBASE_SERVICE_ACCOUNT_JSON', 'WHATSAPP_TOKEN']) assert.equal(env[k], '', `${k} is off on staging`)
  assert.equal(env.GOOGLE_CLIENT_ID, 'cid.apps.googleusercontent.com', 'the same OAuth client: the video shows the client that is verified')
  assert.equal(env.GOOGLE_SERVICES, 'calendar,contacts')
  assert.equal(env.TOKEN_KEY, 'k=')
  // on the box: only the staging unit and directory, and Caddy is reloaded after a check, not restarted
  assert.match(remote, /cd \/opt\/opportune-staging\n/)
  assert.match(remote, /systemctl restart opportune-staging\n/)
  assert.ok(!/systemctl (restart|stop|enable --now) opportune\n/.test(remote), 'the production unit is left alone')
  assert.ok(!remote.includes('/opt/opportune/') && !/\/opt\/opportune[\s"']/.test(remote), 'nothing in production\'s directory')
  assert.ok(!/> \/etc\/caddy\/env/.test(remote), 'production\'s Caddy host list is not rewritten')
  assert.match(remote, /staging\.opportune\.club \{\\n\\treverse_proxy localhost:3401/)
  assert.match(remote, /caddy validate/)
  assert.match(remote, /systemctl reload caddy/)
  assert.ok(!remote.includes('systemctl restart caddy'))
  assert.equal(deploy(['--staging', '203.0.113.9', 'stage.example.org']).env.NODE_URL, 'https://stage.example.org')
})

test('production deploy is as before: /opt/opportune, the unit `opportune`, the .env as it is; the Caddyfile imports the site files', () => {
  const { rsync, remote, env } = deploy(['203.0.113.9', 'opportune.club'])
  assert.equal(rsync.at(-1), 'root@203.0.113.9:/opt/opportune/')
  assert.equal(env.PORT, '3400')
  assert.equal(env.TELEGRAM_BOT_TOKEN, '123:prod-bot')
  assert.match(remote, /systemctl restart opportune\n/)
  assert.match(remote, /OPPORTUNE_HOST=opportune\.club, 203\.0\.113\.9\.sslip\.io/)
  assert.ok(!remote.includes('staging'))
  assert.match(remote, /OPPORTUNE_HOST='opportune\.club, 203\.0\.113\.9\.sslip\.io' caddy validate/, 'a Caddyfile that Caddy does not accept never replaces the one that works')
  assert.match(readFileSync(join(ROOT, 'deploy/Caddyfile'), 'utf8'), /^import \/etc\/caddy\/sites\/\*\.caddy$/m)
})
