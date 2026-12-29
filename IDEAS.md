# Fixes/confusions

- "I want to see more of them / the whole filter: it only nudges about people you've said this about"
  - .......this overindexed on Jess's original comment, for sure.
  - not sure how this should actually work but atm it's super confusing
  - done (Dec 2026): circles replace it (`core/circles.js`, DESIGN.md "Circles")

- the "what I think is going on" is lame - it should be an AI-powered gestalt, not just 4 sensor readouts
  - and should say "...going on for you"
  - done (Dec 2026): an AI summary, cached, with "wrong" (`core/summary.js`, DESIGN.md "Home feed")

- the app seems to treat "porchlight" as like, an ultra central feature? which it isn't
  - like instead of "Friends' porchlights" on the main page it should just be "what's going on with others?"
    - open porchlights are one potential answer to that, but there are many others
  - I do kinda like the prominence of the porchlight icon in the app, tho it's probably a touch big
    - maybe let's do 2-3 icons side-by-side:
      - porchlight
      - call me
      - ??
  - done (Dec 2026): home is the feed (`core/feed.js`); my controls are a row of three: porchlight, call me, later

- porchlight & call me should support "starting in N minutes, I'll be available for M minutes"
  - done (Dec 2026): the Starts chips in both sheets; `startIn` + `minutes` in the app payload

- "call me" is built (Dec 2026). Next: opt-in state detection that ASKS the person "turn on call me?"
  - e.g. a long drive, a walk, a commute. Never turn it on by itself, never tell friends the state
  - "driving alone" is hard to detect, so it is a prompt to the person, not a signal to friends
  - often that's much easier to coordinate than LETS GO FOR A WALK RN - gives people chance to notice and shift gears

- "you and Malcolm both have Dune tonight" when only Zev had it (Zev's report, Dec 28)
  - the match took an equal link as the same event, with no look at the date. Google puts https://g.co/calendar in every
    event it makes from an email (tickets, reservations), so any two of those matched; a shared Zoom room did too
  - fix written (Dec 2026): `sameEvent` in `core/events.js`

- make sure that the system is ready to allow someone to migrate between nodes

# Design

- homepage is too gamey/softwarey, not enough human-connection-y, visually
  - maybe want to redesign the icon as well for that
- make map prettier - Felt? Calvin recommends MapBox - research both
- porchlight is huge win - maybe allow users to customize the art style of their porchlight
  - add schedule for porchlight - maybe also source from ICS etc
    - done (Dec 2026): core/blocks.js: one-off and weekly blocks, skips, calendar titles with a keyword, chat tool

# Data Sources

- MCP servers as data sources

- community archive - this should support not just "put in your own handle" but "track others" somehow. like you can name a bunch of handles,
    or you can name your city and have it notice when anybody in the archive says they're coming to your city

- for the google maps cookie, we should have a native macos app that can just grab it

# Linking of stuff

- at some point we're going to want to be able to link accounts to do various things
  - like Jess (wife) and I are beyond trusted, we're one unit in many ways
  - this is relevant for everything from porchlight to noticing we're on a date (thus may not want to bump into people) etc
  - porchlight part done (Dec 2026): households share one light (`core/households.js`, DESIGN.md "Households"). Date detection etc. not yet

# Marketing

- LiveNearFriends mailing list or events
- Twitter, obvi
- just wom w our friends ofc
- communities like Mox, The Fold, SF Commons, Alembic, 
  - these might also have a role to play as "location" or "event host"... custom data source, join community, something like that

