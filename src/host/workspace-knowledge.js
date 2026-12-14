// Browser-only knowledge reads. Deliberately does not import Taskflow or its services.
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = () => Object.assign(new Error('Knowledge entry is not available in this room and category'), { code: 'bot/refused' })
const KINDS = new Set(['skills', 'candidates', 'insights', 'errors'])
const PAGE = 30
// Identifiers and SQL fragments below are exclusively developer-owned constants.
const TABLES = {
  candidates: 'PRAGMA table_info(candidates)',
  candidate_sources: 'PRAGMA table_info(candidate_sources)',
  skill_catalog: 'PRAGMA table_info(skill_catalog)',
  insights: 'PRAGMA table_info(insights)',
  insight_sources: 'PRAGMA table_info(insight_sources)',
  error_patterns: 'PRAGMA table_info(error_patterns)',
  error_occurrences: 'PRAGMA table_info(error_occurrences)',
  error_question_sets: 'PRAGMA table_info(error_question_sets)',
  real_question_sets: 'PRAGMA table_info(real_question_sets)',
}
const clip = (value, limit) => String(value ?? '').slice(0, limit)
function tags(value) {
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter(tag => typeof tag === 'string').slice(0, 48).map(tag => clip(tag, 100)) : []
  } catch { return [] }
}
function visibleRoom(rt, id) {
  const rooms = rt.state.rooms
  const room = rooms && Object.hasOwn(rooms, id) ? rooms[id] : undefined
  if (!room || room.id !== id || room.hidden) throw invalid('An exact, existing visible room ID is required')
}

function read(db, { roomId, kind, query, offset, id }) {
  const columns = Object.fromEntries(Object.entries(TABLES).map(([table, sql]) => [table, new Set(db.prepare(sql).all().map(row => row.name))]))
  const has = (table, ...names) => names.every(name => columns[table].has(name))
  const empty = () => {
    if (id !== undefined) throw refused()
    return { roomId, kind, entries: [], total: 0, more: null, available: true }
  }
  let base
  if (kind === 'skills' || kind === 'candidates') {
    if (!has('candidates', 'id', 'room', 'title', 'text', 'status', 'at')) return empty()
    base = `SELECT id,room,title,text,status,at,
      ${has('candidates', 'tier') ? 'tier' : 'NULL AS tier'},
      ${has('candidates', 'bot_review') ? 'bot_review' : 'NULL AS bot_review'},
      ${has('candidates', 'owner_review') ? 'owner_review' : 'NULL AS owner_review'}
      FROM candidates WHERE ${kind === 'skills' ? "status='approved'" : "(status<>'approved' OR status IS NULL)"}`
  } else if (kind === 'insights') {
    if (!has('insights', 'plan_id', 'room', 'title', 'text', 'at')) return empty()
    base = `SELECT plan_id AS id,plan_id,room,title,text,at,
      ${has('insights', 'error_text') ? 'error_text' : 'NULL AS error_text'} FROM insights`
  } else {
    if (!has('error_patterns', 'id', 'room', 'error_text', 'at')) return empty()
    base = `SELECT id,room,substr(error_text,1,120) AS title,error_text AS text,at,
      ${has('error_patterns', 'source_bot') ? 'source_bot' : 'NULL AS source_bot'},
      ${has('error_patterns', 'occurrences') ? 'occurrences' : 'NULL AS occurrences'} FROM error_patterns`
  }
  // instr, not LIKE: %, _ and quotes are literal search text, never SQL.
  const where = `room=? AND (?='' OR instr(lower(title),lower(?))>0 OR instr(lower(text),lower(?))>0)${id === undefined ? '' : ' AND id=?'}`
  const args = [roomId, query, query, query, ...(id === undefined ? [] : [id])]
  const total = Number(db.prepare(`SELECT count(*) AS total FROM (${base}) WHERE ${where}`).get(...args).total)
  if (id !== undefined && total === 0) throw refused()
  const limit = id === undefined ? 500 : 12000
  // Project bounded text in SQLite, rather than loading large stored bodies into JS.
  const fields = kind === 'skills' || kind === 'candidates'
    ? `status,tier,substr(bot_review,1,?) AS bot_review,substr(owner_review,1,?) AS owner_review,`
    : kind === 'insights' ? 'plan_id,substr(error_text,1,?) AS error_text,' : 'source_bot,occurrences,'
  const bounds = kind === 'skills' || kind === 'candidates' ? [limit, limit] : kind === 'insights' ? [limit] : []
  const rows = db.prepare(`SELECT id,substr(title,1,12000) AS title,substr(text,1,?) AS text,at,${fields.slice(0, -1)}
    FROM (${base}) WHERE ${where} ORDER BY at DESC,id ASC LIMIT ? OFFSET ?`)
    .all(limit, ...bounds, ...args, id === undefined ? PAGE : 1, id === undefined ? offset : 0)
  const entries = rows.map(row => {
    const entry = { id: String(row.id), title: row.title, text: row.text }
    if (typeof row.at === 'number' && Number.isFinite(row.at)) entry.at = row.at
    if (kind === 'skills' || kind === 'candidates') {
      for (const [field, key] of [['status', 'status'], ['tier', 'tier'], ['bot_review', 'botReview'], ['owner_review', 'ownerReview']]) {
        if (row[field] != null) entry[key] = row[field]
      }
      entry.sourceIds = has('candidate_sources', 'candidate_id', 'room', 'source_id')
        ? db.prepare('SELECT source_id FROM candidate_sources WHERE candidate_id=? AND room=? ORDER BY source_id').all(row.id, roomId).map(source => source.source_id) : []
      entry.tags = has('skill_catalog', 'skill_id', 'tags')
        ? tags(db.prepare('SELECT substr(tags,1,12000) AS tags FROM skill_catalog WHERE skill_id=?').get(row.id)?.tags) : []
    } else if (kind === 'insights') {
      entry.planId = row.plan_id
      if (row.error_text != null) entry.errorText = row.error_text
      if (id !== undefined && has('insight_sources', 'plan_id', 'room', 'card_id', 'member', 'text')) {
        const error = has('insight_sources', 'error_text') ? 'substr(error_text,1,12000)' : 'NULL'
        entry.sources = db.prepare(`SELECT card_id,member,substr(text,1,12000) AS text,${error} AS error_text
          FROM insight_sources WHERE plan_id=? AND room=? ORDER BY card_id`).all(row.id, roomId)
          .map(source => ({ id: source.card_id, member: clip(source.member, 256), text: source.text,
            ...(source.error_text == null ? {} : { errorText: source.error_text }) }))
      }
    } else {
      if (row.source_bot != null) entry.sourceBot = row.source_bot
      if (row.occurrences != null) entry.occurrences = row.occurrences
      entry.status = 'observed'
      if (has('error_question_sets', 'id', 'pattern_id', 'room', 'status')) {
        // Only the selected page's patterns are enriched; never enumerate all sets.
        const set = db.prepare(`SELECT id,status,
          ${has('error_question_sets', 'tester_bot') ? 'tester_bot' : 'NULL AS tester_bot'},
          ${has('error_question_sets', 'test_plan_id') ? 'test_plan_id' : 'NULL AS test_plan_id'},
          ${has('error_question_sets', 'test_card_id') ? 'test_card_id' : 'NULL AS test_card_id'},
          ${has('error_question_sets', 'method') ? 'substr(method,1,?)' : 'substr(NULL,1,?)'} AS method
          FROM error_question_sets WHERE pattern_id=? AND room=? ORDER BY id LIMIT 1`).get(limit, row.id, roomId)
        if (set) {
          entry.status = set.status ?? 'observed'
          for (const [field, key] of [['tester_bot', 'testerBot'], ['test_plan_id', 'planId'], ['test_card_id', 'cardId'], ['method', 'method']]) {
            if (set[field] != null) entry[key] = set[field]
          }
          if (!entry.method && has('real_question_sets', 'wrong_set_id', 'room', 'method')) {
            const real = db.prepare('SELECT substr(method,1,?) AS method FROM real_question_sets WHERE wrong_set_id=? AND room=? LIMIT 1').get(limit, set.id, roomId)
            if (real?.method != null) entry.method = real.method
          }
        }
      }
      if (id !== undefined && has('error_occurrences', 'pattern_id', 'room', 'id', 'source_bot', 'error_text')) {
        entry.sources = db.prepare(`SELECT id,source_bot,substr(error_text,1,12000) AS error_text
          FROM error_occurrences WHERE pattern_id=? AND room=? ORDER BY id`).all(row.id, roomId)
          .map(source => ({ id: String(source.id), member: clip(source.source_bot, 256), text: source.error_text, errorText: source.error_text }))
      }
    }
    return entry
  })
  return { roomId, kind, entries, total, more: id === undefined && offset + PAGE < total ? offset + PAGE : null, available: true }
}

export function install(rt) {
  rt.workspaceKnowledge = async body => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Invalid knowledge request')
    const { roomId, kind, id } = body
    const query = body.query === undefined ? '' : body.query
    const offset = body.offset === undefined ? 0 : body.offset
    if (typeof roomId !== 'string' || !roomId || roomId.length > 256) throw invalid('Invalid room ID')
    if (!KINDS.has(kind)) throw invalid('Invalid knowledge category')
    if (typeof query !== 'string' || query.length > 120) throw invalid('Query must be at most 120 characters')
    if (!Number.isInteger(offset) || offset < 0 || offset > 1000000) throw invalid('Invalid knowledge offset')
    if (id !== undefined && (typeof id !== 'string' || !id || id.length > 256)) throw invalid('Invalid entry ID')
    await rt.load()
    visibleRoom(rt, roomId)
    const path = join(rt.taskflowHome ?? join(rt.home, 'plugin-data', 'hermes-bot-taskflow'), 'knowledge.sqlite')
    try {
      if (!statSync(path).isFile()) throw refused()
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      if (id !== undefined) throw refused()
      return { roomId, kind, entries: [], total: 0, more: null, available: false }
    }
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      // The schema probes, count, page and related detail all share one snapshot.
      db.exec('BEGIN')
      return read(db, { roomId, kind, query, offset, id })
    } finally {
      // Closing rolls back the read transaction, on success as well as failure.
      db.close()
    }
  }
}
