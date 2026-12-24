import { createHash } from 'node:crypto'
import { uid, now } from './db.js'

// Full traces of LLM steps, so a decision can be audited later: was it the prompt or the data? Could a smaller model
// do it? One llm_traces row per call: the process, the prompt version, the system prompt's sha (the text itself is kept
// once in kv prompt:<sha>), the model, the full input and output, any error, and the person's rating of the result.
// (The Judge's calls are here too, process 'judge', with decisions.trace_id pointing at them. The webhook source keeps
// its own on its delivery rows.)
export const sha = text => createHash('sha256').update(text).digest('hex').slice(0, 16)

export function makeTraces(db) {
  const T = {
    // → the row. system is stored once per sha; input/output are strings (objects are JSON-encoded).
    save({ personId = null, process, promptVersion = null, system = null, model = null, input = null, output = null, error = null, durationMs = null }) {
      const systemSha = system ? sha(system) : null
      if (systemSha && db.kvGet(`prompt:${systemSha}`) === undefined) db.kvSet(`prompt:${systemSha}`, { system, promptVersion, at: now() })
      const str = v => (v == null ? null : typeof v === 'string' ? v : JSON.stringify(v))
      const row = { id: uid(), person_id: personId, process, prompt_version: promptVersion, system_sha: systemSha, model, input: str(input), output: str(output),
        error: error ? String(error).slice(0, 1000) : null, duration_ms: durationMs, at: now() }
      db.insert('llm_traces', row)
      return row
    },
    get(id) { return db.get('select * from llm_traces where id = ?', id) || null },
    // the system prompt a trace used, back from its sha
    system(systemSha) { return db.kvGet(`prompt:${systemSha}`)?.system ?? null },
    rate(id, personId, rating, note) {
      return db.run('update llm_traces set rating = ?, rating_note = ?, rated_at = ? where id = ? and person_id = ?', rating, note || null, now(), id, personId).changes > 0
    },
    recent(personId, process, limit = 10) {
      return db.all('select * from llm_traces where person_id = ? and process = ? order by at desc, rowid desc limit ?', personId, process, limit)
    },
  }
  return T
}
