// What an event observation says about the person who has it. Deterministic helpers for triggers.

// Partiful's calendar feed puts this in the place field of an event the person has not answered
const PLACE_HIDDEN = /location (?:is )?(?:available|shown|revealed|visible) (?:once|after|when) (?:you(?:'ve| have)? )?rsvp/i
const HOLIDAY_CAL = /\bholidays?\b/i
const PARTY_SITE = /(?:^|\/\/|\.)(?:partiful\.com|lu\.ma|luma\.com|eventbrite\.[a-z.]+|meetup\.com|facebook\.com\/events)/i
const GATHERING = /\b(?:party|potluck|dinner|brunch|bbq|barbecue|picnic|housewarming|open house|birthday|bday|feast|games? night|salon|concert|gig|festival|karaoke|bonfire|gathering|hangout|soir[ée]e)\b/i
const MAY_BRING = /(?:\+ ?1s? (?:are |is )?(?:welcome|ok|fine|encouraged))|\b(?:bring (?:a |your |some )?(?:friends?|others|anyone|someone|a guest|guests|a plus[- ]one|\+ ?1s?)|plus[- ]ones? (?:are |is )?(?:welcome|ok|fine|encouraged)|feel free to (?:invite|forward|share|pass)|invite (?:your |a )?(?:friends?|others|anyone)|friends (?:are )?welcome|(?:all|everyone|anyone) (?:is |are )?welcome|open to (?:all|everyone|the public)|open invite|public event|tell your friends|spread the word|the more the merrier)\b/i

// The person's own answer: 'hosting' | 'going' | 'maybe' | 'invited' | 'declined' | 'unknown'.
// 'invited' is "asked, not answered". An event with no guests that sits on their calendar is theirs: 'going'.
export function myStatus(e) {
  const d = e?.data || {}
  const s = String(d.rsvpStatus || '').toLowerCase()
  if (String(d.status || '').toUpperCase() === 'CANCELLED' || s === 'cancelled' || s === 'declined') return 'declined'
  if (['hosting', 'going', 'maybe'].includes(s)) return s
  if (s === 'invited' || s === 'waitlist' || PLACE_HIDDEN.test(d.location || '')) return 'invited'
  if (s && s !== 'unknown') return 'unknown'
  return (d.attendees || []).length ? 'unknown' : 'going'
}
export const placeHidden = e => PLACE_HIDDEN.test(e?.data?.location || '')

// A public-holidays calendar ("Holidays in United States"), which every subscriber "has"
export const isHoliday = e => HOLIDAY_CAL.test(e?.data?.calendar || '')

// A get-together that a friend could come to: it is on a party site, or its title names one
export function isSocial(e) {
  const d = e?.data || {}
  return d.provider === 'partiful' || PARTY_SITE.test(d.url || '') || /\|\s*(?:partiful|luma)\s*$/i.test(d.title || '') || GATHERING.test(d.title || '')
}

// May a guest ask someone else along? → { basis: 'host' | 'says so' | 'not known', quote? }
export function guestsMayInvite(e) {
  if (myStatus(e) === 'hosting') return { basis: 'host' }
  const m = MAY_BRING.exec(e?.data?.description || '')
  return m ? { basis: 'says so', quote: m[0] } : { basis: 'not known' }
}
