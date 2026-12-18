// Two people on the system are physically close and both recent. Deterministic; the Judge decides if it's worth a buzz.
// One opportunity per recipient: the other person's place name appears in a recipient's summary/evidence only when
// that person grants the recipient askWhereabouts (their edge toward the recipient). Distance alone is always fine.
// A fix taken in a vehicle (speed, or the phone's motion state) never counts: two cars passing, or one driving past a
// friend on the sidewalk, is not a chance to hang out. Once out of the car they are a candidate on the next fix.
import { inVehicle, history } from '../../core/motion.js'

const FRESH_MS = 40 * 60e3
export default {
  id: 'nearby',
  name: 'Friend nearby',
  on: ['location'],
  radiusM: 600,
  run(ctx, { observation: o, person }) {
    const me = o.data
    if (!me?.lat) return []
    if (inVehicle(o, history(ctx, person.id, o).motions)) return []
    const out = []
    for (const f of ctx.people.connections(person.id)) {   // either direction, so a shadow (Maps contact) moving near me counts too
      // viewer: my own sources' view of them counts (my Maps view of a friend); it is for me only, so only my side is told
      const theirs = ctx.observations.latest(f.id, 'location', { within: FRESH_MS, viewer: person.id })
      if (!theirs?.data?.lat) continue
      if (inVehicle(theirs, history(ctx, f.id, theirs).motions)) continue
      const d = ctx.geo.distanceM(me, theirs.data)
      if (d > this.radiusM) continue
      // someone at home + the other nearby is porchlightProximity's job (drop-in flow); both home is not news
      if (me.placeName === 'home' || theirs.data.placeName === 'home') continue
      const hourKey = new Date().toISOString().slice(0, 13)
      const sides = [{ p: person, loc: { at: o.at, data: me } }, { p: f, loc: theirs }]
      for (const [i, side] of sides.entries()) {
        const other = sides[1 - i]
        if (theirs.owner_id && side.p.id !== theirs.owner_id) continue
        const canSeePlace = !!ctx.people.rel(other.p.id, side.p.id)?.effectiveGrants?.askWhereabouts
        const otherPlace = canSeePlace ? other.loc.data.placeName || null : null
        const myPlace = side.loc.data.placeName || null
        out.push({
          kind: 'nearby', participants: [side.p.id, other.p.id], primary: side.p.id,
          summary: `${side.p.display_name} and ${other.p.display_name} are ${ctx.geo.fmtDistance(d)} apart right now${otherPlace ? ` (${other.p.display_name} is at ${otherPlace})` : ''}${myPlace ? ` (${side.p.display_name} is at ${myPlace})` : ''}.`,
          evidence: [
            { kind: 'location', who: side.p.id, at: side.loc.at, placeName: myPlace, ageMin: ctx.geo.minutesAgo(side.loc.at) },
            { kind: 'location', who: other.p.id, at: other.loc.at, placeName: otherPlace, ageMin: ctx.geo.minutesAgo(other.loc.at) },
          ],
          dedupeKey: `nearby:${[person.id, f.id].sort().join(':')}:${side.p.id}:${hourKey}`,
          expiresAt: new Date(Date.now() + 45 * 60e3).toISOString(),
        })
      }
    }
    return out
  },
}
