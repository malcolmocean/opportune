// Power-user tools that run on a member's own machine and push into this node: MapperWrapper (Google Maps location
// sharing) and pairtaifail (Partiful). They live in their own repos under one GitHub org, set with TOOLS_ORG
// (e.g. `github.com/some-org` or `https://github.com/some-org`). Unset → no links; the app still shows the ingest URL.
// Sources name their tool with `tool: '<id>'` in the manifest; the app gets `toolUrl` next to it.

export const TOOLS = {
  mapperwrapper: { name: 'MapperWrapper', repo: 'mapperwrapper', what: 'Google Maps location sharing from your own computer' },
  pairtaifail: { name: 'pairtaifail', repo: 'pairtaifail', what: 'your Partiful events and guest lists from your own computer' },
}

export function toolsOrg(env = process.env) {
  const v = String(env?.TOOLS_ORG || '').trim().replace(/\/+$/, '')
  if (!v) return null
  return /^https?:\/\//.test(v) ? v : `https://${v.includes('/') ? v : `github.com/${v}`}`
}

// → the repo URL of a tool, or null when TOOLS_ORG is unset or the tool is unknown
export function toolUrl(env, id) {
  const org = toolsOrg(env), t = TOOLS[id]
  return org && t ? `${org}/${t.repo}` : null
}
