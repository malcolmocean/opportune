import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

export const uid = () => randomUUID().replaceAll('-', '').slice(0, 20)
export const now = () => new Date().toISOString()

const SCHEMA = `
create table if not exists people (
  id text primary key,
  node_url text not null,
  remote integer not null default 0,
  display_name text,
  pubkey text,
  privkey text,
  tz text default 'America/Los_Angeles',
  home_place_id text,
  dropin_note text not null default '',   -- standing note for drop-ins; a status note overrides it one time
  story text not null default '',         -- plain-text "what I'm up for and when"; friends and agents read it
  policy json not null default '{}',
  onboarding json not null default '{}',
  created_at text not null
);
create table if not exists identities (   -- core/identities.js: who is who, across channels and sources
  person_id text not null references people(id),
  kind text not null,               -- telegram | fcm | email | phone | mapsShareId | googleContactId | partifulUserId | twitter | ...
  value text not null,              -- normalized (core/identities.js norm)
  verified integer not null default 0,   -- 1: the person proved it (sign-in link, Telegram's own contact, a channel token); only these merge shadows
  source_id text,                   -- the source or channel that recorded it
  owner_id text references people(id),   -- null: the person's own (one person per kind+value); else the owner whose source saw it (several people may share one, e.g. a landline)
  meta json not null default '{}',
  created_at text not null
);
create unique index if not exists identities_self on identities(kind, value) where owner_id is null;
create unique index if not exists identities_owned on identities(owner_id, kind, value, person_id) where owner_id is not null;
create index if not exists identities_person on identities(person_id);
create table if not exists source_configs (
  id text primary key,
  person_id text not null references people(id),
  source_id text not null,
  token text not null,
  config json not null default '{}',
  enabled integer not null default 1,
  last_poll_at text,
  last_error text,
  created_at text not null
);
create table if not exists observations (
  id text primary key,
  person_id text not null references people(id),
  source_id text not null,
  kind text not null,               -- location|event|status|intent|motion|mention|correction
  at text not null,
  until text,
  data json not null,
  raw json,
  dedupe_key text,
  created_at text not null
);
create index if not exists obs_person_kind_at on observations(person_id, kind, at desc);
create table if not exists places (
  id text primary key,
  owner_id text references people(id),
  name text not null,
  lat real not null, lng real not null,
  radius_m real not null default 150,
  shared integer not null default 0,
  created_at text not null
);
create table if not exists relationships (
  from_id text not null references people(id),
  to_id text not null references people(id),
  tier text not null default 'friend',   -- acquaintance|friend|trusted
  want_more integer not null default 0,  -- legacy: migrated into circles (core/circles.js); no longer read
  travel integer not null default 1,     -- legacy mirror of policy.travel; read the resolved value from people.rel().travel
  note text default '',
  grants json not null default '{}',
  via json not null default '{}',
  vouch integer not null default 0,
  created_at text not null,
  primary key (from_id, to_id)
);
create table if not exists invites (
  code text primary key,
  inviter_id text not null references people(id),
  invitee_name text,
  want_more integer not null default 1,  -- legacy: an open invite with no circle_id and want_more = 1 puts the joiner in Seek out
  tier text not null default 'friend',
  used_by text,
  expires_at text not null,
  created_at text not null
);
create table if not exists opportunities (
  id text primary key,
  trigger_id text not null,
  kind text not null,
  participants json not null,
  primary_id text,
  summary text not null,
  evidence json not null default '[]',
  dedupe_key text,
  expires_at text,
  status text not null default 'pending',  -- pending|judged|expired
  created_at text not null
);
create unique index if not exists opp_dedupe on opportunities(dedupe_key) where dedupe_key is not null;
create table if not exists decisions (
  id text primary key,
  person_id text not null references people(id),
  opportunity_id text references opportunities(id),
  verdict text not null,            -- suppress|nudge|ask
  reasoning text,
  nudge_id text,
  rating text,                      -- good|bad
  rating_note text,
  rated_at text,
  created_at text not null
);
create table if not exists nudges (
  id text primary key,
  person_id text not null references people(id),
  decision_id text references decisions(id),
  text text not null,
  actions json not null default '[]',
  channel text,
  external_id text,
  response text,                    -- action key chosen
  responded_at text,
  expires_at text,
  created_at text not null
);
create table if not exists query_log (
  id text primary key,
  from_id text not null, to_id text not null, kind text not null,
  text text, answer text, reason text,
  created_at text not null
);
create index if not exists ql_rate on query_log(from_id, to_id, kind, created_at);
create table if not exists chat_log (
  id text primary key,
  person_id text not null,
  role text not null,
  content json not null,
  created_at text not null
);
create table if not exists contacts (
  owner_id text not null references people(id),
  kind text not null,               -- email | phone
  value text not null,              -- normalized (lowercase email, E.164-ish digits)
  name text,
  created_at text not null,
  primary key (owner_id, kind, value)
);
create index if not exists contacts_value on contacts(kind, value);
create table if not exists circles (      -- core/circles.js: a person's private groups of friends, each with a nudge policy
  id text primary key,
  owner_id text not null references people(id),
  key text,                         -- 'seek' | 'happy' | 'maybe' for the starter circles (fixed across renames); null for ones the person made
  name text not null,
  position integer not null default 0,
  is_default integer not null default 0,   -- new connections land here
  policy json not null default '{}',       -- { nudgeUpTo, kinds: { kind: 'nudge'|'feed-only'|'never' }, travel }
  created_at text not null
);
create index if not exists circles_owner on circles(owner_id);
create table if not exists circle_members (
  circle_id text not null references circles(id) on delete cascade,
  person_id text not null references people(id),
  created_at text not null,
  primary key (circle_id, person_id)
);
create index if not exists circle_members_person on circle_members(person_id);
create table if not exists households (   -- core/households.js: people who share one porchlight (a couple, housemates)
  id text primary key,
  name text,                        -- optional; null = the members' names
  created_at text not null
);
create table if not exists household_members (
  household_id text not null references households(id) on delete cascade,
  person_id text not null references people(id),
  created_at text not null,
  primary key (household_id, person_id)
);
create unique index if not exists household_members_person on household_members(person_id);   -- one household per person
create table if not exists blocks (   -- core/blocks.js: scheduled porchlight / call me ("Saturday 2–5pm", "every Tuesday 7–9pm")
  id text primary key,
  person_id text not null references people(id),   -- who scheduled it (a porchlight block is the household's light)
  kind text not null,               -- porchlight | callme
  state text,                       -- porchlight: open | ask
  date text,                        -- one-off: local YYYY-MM-DD
  days json,                        -- weekly: [0..6], 0 = Sunday
  start text not null,              -- local HH:MM
  end_time text not null,           -- local HH:MM; at or before start = past midnight
  tz text not null,                 -- the wall clock start/end are on
  note text,
  from_date text,                   -- weekly: first local date
  until_date text,                  -- weekly: last local date; null = no end
  exceptions json not null default '{}',   -- weekly: { 'YYYY-MM-DD': null (skip) | { start?, end?, note? } }
  origin text not null default 'app',      -- app | agent
  created_at text not null,
  updated_at text not null
);
create index if not exists blocks_person on blocks(person_id);
create table if not exists kv (k text primary key, v json);
create table if not exists llm_usage (
  id text primary key,
  person_id text,                   -- who the call was on behalf of (null for system-wide calls)
  process text not null,            -- judge | agent-chat | query:<kind> | source:<id> | ...
  model text not null,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cache_read_tokens integer not null default 0,
  cache_write_tokens integer not null default 0,
  cost_usd real,                    -- null when the model is not in the price table
  duration_ms integer,
  at text not null,
  created_at text not null
);
create index if not exists llm_usage_person_at on llm_usage(person_id, at);
create index if not exists llm_usage_process_at on llm_usage(process, at);
create table if not exists source_deliveries (   -- core/sources.js: the last few POSTs to each ingest URL, for the person to check
  id text primary key,
  source_config_id text not null,
  person_id text not null,
  at text not null,
  status text not null,             -- ok | error
  error text,
  inserted integer not null default 0,
  body text,                        -- the request body, cut to 4 KB
  trace json,                       -- an LLM step's full trace (sources/webhook): prompt version, input, output, model
  created_at text not null
);
create table if not exists links (   -- core/links.js: "link your accounts?" after a shadow merged by an email/phone match
  owner_id text not null references people(id),    -- had the shadow; their edge is grantsLocked until both say yes
  person_id text not null references people(id),   -- the member the shadow merged into
  owner_says text,                  -- yes | no | null (not answered)
  person_says text,                 -- yes | no | null
  shadow_id text,
  created_at text not null,
  done_at text,                     -- both said yes (linked) or one said no (closed)
  primary key (owner_id, person_id)
);
create index if not exists links_person on links(person_id);
create table if not exists llm_traces (   -- the full trace of an LLM step (core/traces.js): what went in, what came out, how it was rated
  id text primary key,
  person_id text,
  process text not null,            -- summary | ...
  prompt_version text,
  system_sha text,                  -- the system prompt is kept once per sha in kv prompt:<sha>
  model text,
  input text,
  output text,
  error text,
  duration_ms integer,
  rating text,                      -- wrong | right
  rating_note text,
  rated_at text,
  at text not null
);
create table if not exists waitlist (   -- core/waitlist.js: people who asked for an invite while sign-up is invite-only
  email text primary key,           -- lower-cased; asking again updates the row
  name text,
  city text not null,
  note text,                        -- "who do you know who's in?" and the like
  ip text,
  invited_at text,                  -- set by hand (or a later tool) once someone sends them an invite
  created_at text not null,
  updated_at text not null
);
create index if not exists llm_traces_person on llm_traces(person_id, process, at desc);
create index if not exists source_deliveries_sc on source_deliveries(source_config_id, at desc);
`

// Columns added after a table first shipped. `create table if not exists` leaves an existing table alone,
// so each is checked against pragma table_info and added when missing. [table, column, definition]
const MIGRATIONS = [
  ['decisions', 'trace_id', 'text'],                        // the llm_traces row of the Judge's call (core/judge.js); null for a gate or the stub
  ['people', 'dropin_note', `text not null default ''`],
  ['people', 'story', `text not null default ''`],
  ['invites', 'max_uses', `integer not null default 1`],   // >1: a party link (one QR, many people)
  ['invites', 'uses', `integer not null default 0`],       // rows from before this column count used_by as one use
  ['invites', 'label', 'text'],                            // what a party link is for ("Saturday's party", "cards")
  ['invites', 'kind', 'text'],                             // party links: 'print' (flyer, cards) or 'phone' (the QR sheet in the app); null for one-time invites
  ['opportunities', 'not_before', 'text'],                 // held until then (an ask about tomorrow waits for 5pm; quiet hours hold to their end); null = judge now
  ['opportunities', 'effort', 'text'],                    // very-cheap | cheap | some: the trigger's, else KIND_EFFORT (core/circles.js)
  ['relationships', 'policy', `json not null default '{}'`],   // per-person override of circle policy: { nudgeUpTo, kinds, travel }
  ['invites', 'circle_id', 'text'],                        // the inviter's circle for the joiner; null = their default circle
  ['observations', 'owner_id', 'text'],                    // set: an owner's source saw this about the person (their Maps view of a friend); only that owner sees it
  ['invites', 'shadow_id', 'text'],                        // made from a shadow's row: accepting merges that shadow into the joiner (core/identities.js)
  ['people', 'avatar_url', 'text'],                        // picture friends see; null = initials
  ['people', 'avatar_source', 'text'],
  ['contacts', 'source_id', 'text'],                      // which source added the row (googleContacts; null = the phone app), so a disconnect can delete its rows                     // 'google' (refreshed on each Google sign-in) | 'custom' (the person set it; Google never overwrites it)
  ['observations', 'source_config_id', 'text'],            // which of the person's source configs brought it in (a person can have several webhooks); null for rows from before
  ['opportunities', 'caps', 'json'],
  ['nudges', 'met', 'integer'],                            // "Did you meet?" after a yes: 1 met, 0 didn't, null not answered (core/feed.js)
  ['nudges', 'met_at', 'text'],
  ['opportunities', 'origin', 'json'],                     // { sourceId, personId, ownerId, configId }: the observation that set it off (core/observations.js fire), so Disconnect can delete what a source's data led to (core/erase.js derived); null for cron triggers and rows from before                       // { [personId]: 'nudge'|'feed-only'|'never' }: the other side's policy caps this person's verdict (a host's circles for a porchlight or call me)
]

export function openDb(path = process.env.DB_PATH || './data/opportune.db') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('pragma journal_mode = wal')
  db.exec('pragma foreign_keys = on')
  const oldIdentities = identitiesV1(db)
  db.exec(SCHEMA)
  migrate(db)
  if (oldIdentities) copyIdentitiesV1(db)
  // dedupe per owner too: two owners' Maps views of one friend are two rows (needs owner_id, so after migrate)
  db.exec(`drop index if exists obs_dedupe;
    create unique index if not exists obs_dedupe_owner on observations(person_id, source_id, coalesce(owner_id, ''), dedupe_key) where dedupe_key is not null`)
  return wrap(db)
}

// identities v1 was (person_id, channel, external_id, meta), one row per channel binding. v2 (core/identities.js) adds
// kind/value/verified/source_id/owner_id so sources can record a shadow's email, phone or Maps id per owner.
// The old table is renamed before SCHEMA runs (its indexes need the new columns), then copied over and dropped.
function identitiesV1(db) {
  const cols = db.prepare('pragma table_info(identities)').all().map(c => c.name)
  if (!cols.includes('channel')) return false
  db.exec('alter table identities rename to identities_v1')
  return true
}
function copyIdentitiesV1(db) {
  db.exec('begin')
  try {
    // a phone typed into the app (meta.from = 'callme') is the person's say-so, not proof; Telegram's own-contact share and the rest are
    db.exec(`insert or ignore into identities (person_id, kind, value, verified, source_id, owner_id, meta, created_at)
      select person_id, channel, external_id,
        case when channel = 'phone' and json_extract(coalesce(meta, '{}'), '$.from') = 'callme' then 0 else 1 end,
        channel, null, coalesce(meta, '{}'), '${now()}' from identities_v1`)
    db.exec('drop table identities_v1')
    db.exec('commit')
  } catch (e) { db.exec('rollback'); throw e }
}

function migrate(db) {
  for (const [table, col, def] of MIGRATIONS) {
    const have = db.prepare(`pragma table_info(${table})`).all().some(c => c.name === col)
    if (!have) db.exec(`alter table ${table} add column ${col} ${def}`)
  }
}

// Small conveniences: JSON columns in/out, and row helpers.
function wrap(db) {
  const j = v => (v === undefined ? null : JSON.stringify(v))
  return {
    raw: db,
    j,
    run: (sql, ...p) => db.prepare(sql).run(...p),
    get: (sql, ...p) => db.prepare(sql).get(...p),
    all: (sql, ...p) => db.prepare(sql).all(...p),
    insert(table, row) {
      const keys = Object.keys(row)
      const vals = keys.map(k => {
        const v = row[k]
        return v !== null && typeof v === 'object' ? JSON.stringify(v) : v === undefined ? null : v
      })
      db.prepare(`insert into ${table} (${keys.join(',')}) values (${keys.map(() => '?').join(',')})`).run(...vals)
      return row
    },
    kvGet(k) { const r = db.prepare('select v from kv where k = ?').get(k); return r ? JSON.parse(r.v) : undefined },
    kvSet(k, v) { db.prepare('insert into kv (k, v) values (?, ?) on conflict(k) do update set v = excluded.v').run(k, JSON.stringify(v)) },
  }
}

export const parseRow = (row, jsonCols = []) => {
  if (!row) return row
  for (const c of jsonCols) if (typeof row[c] === 'string') { try { row[c] = JSON.parse(row[c]) } catch {} }
  return row
}
