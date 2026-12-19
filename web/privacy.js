import { readFileSync } from 'node:fs'

// /privacy: site/privacy.html. Google's OAuth consent screen links here, and the home page links here too.
// The page names privacy@opportune.club as the address for questions and for "delete my account". PRIVACY_EMAIL puts
// another address in its place, everywhere on the page (links and text). Mount this before express.static('site'), so
// that /privacy.html gets the same treatment.
export const PRIVACY_EMAIL_DEFAULT = 'privacy@opportune.club'

export function mountPrivacy(app, env = process.env, { root = 'site' } = {}) {
  app.get(['/privacy', '/privacy.html'], (_req, res) => {
    const mail = String(env.PRIVACY_EMAIL || '').trim()
    const html = readFileSync(`${root}/privacy.html`, 'utf8')
    res.type('html').send(mail && mail !== PRIVACY_EMAIL_DEFAULT ? html.replaceAll(PRIVACY_EMAIL_DEFAULT, mail) : html)
  })
}
