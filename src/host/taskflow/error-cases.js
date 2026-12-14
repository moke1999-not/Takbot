import { createHash, randomUUID } from 'node:crypto'

const KEY_THRESHOLD = 2
const SET_THRESHOLD = 3
const SET_RETENTION = 15 * 24 * 3600
const SIMILARITY_THRESHOLD = 0.60
const digest = value => createHash('sha256').update(value, 'utf8').digest('hex')
const requiredText = (value, label, max = 12000) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`invalid_${label}`)
  return value.trim()
}
const body = value => String(value).normalize('NFKC').replace(/^##[^\n]*\n/gm, ' ')
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const similarity = (left, right) => {
  const a = body(left).replace(/ /g, '')
  const b = body(right).replace(/ /g, '')
  if (a === b) return 1
  if (Math.min(a.length, b.length) < 16) return 0
  const grams = value => new Set(Array.from({ length: value.length - 2 }, (_, index) => value.slice(index, index + 3)))
  const leftGrams = grams(a)
  const rightGrams = grams(b)
  let shared = 0
  for (const gram of leftGrams) if (rightGrams.has(gram)) shared++
  return 2 * shared / (leftGrams.size + rightGrams.size)
}
const errorFingerprint = value => digest(body(value))
const wrongSetView = row => ({
  id: row.id, source_bot: row.source_bot, error_text: row.error_text, occurrences: row.occurrences,
  status: row.status, ...(row.tester_bot ? { tester_bot: row.tester_bot } : {}),
  ...(row.test_plan_id ? { test_plan_id: row.test_plan_id } : {}),
  ...(row.test_card_id ? { test_card_id: row.test_card_id } : {}),
  ...(row.method ? { method: row.method } : {}), ...(row.real_set_id ? { real_set_id: row.real_set_id } : {}),
  created_at: row.created_at, ...(row.completed_at ? { completed_at: row.completed_at } : {}),
})
const realSetView = row => ({
  id: row.id, wrong_set_id: row.wrong_set_id, source_bot: row.source_bot,
  error_text: row.error_text, method: row.method, created_at: row.created_at,
  ...(row.last_called_at ? { last_called_at: row.last_called_at } : {}),
})
export const errorWakeKey = (kind, id) => digest(JSON.stringify([kind, id])).slice(0, 32)

export class ErrorCases {
  constructor(knowledge) {
    this.knowledge = knowledge
    this.db = knowledge.db
    this.available = ['error_patterns', 'error_occurrences', 'error_question_sets', 'real_question_sets']
      .every(name => Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)))
    this.hashing = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='error_wakes'").get())
  }

  record(room, planId, notes) {
    if (this.knowledge.readOnly || !this.available) return []
    return this.knowledge.write(() => {
      const recorded = []
      for (const note of notes) {
        if (typeof note.errorText !== 'string' || !note.errorText.trim()) continue
        const cardId = requiredText(note.card_id, 'card_id')
        const sourceBot = requiredText(note.member, 'member')
        const errorText = requiredText(note.errorText, 'error_text')
        let pattern = this.db.prepare('SELECT * FROM error_patterns WHERE room=? AND source_bot=? ORDER BY last_at,id')
          .all(room, sourceBot).find(row => similarity(row.error_text, errorText) >= SIMILARITY_THRESHOLD)
        const now = this.knowledge.clock()
        if (!pattern) {
          const id = randomUUID()
          this.db.prepare('INSERT INTO error_patterns(id,room,source_bot,fingerprint,error_text,at,last_at) VALUES(?,?,?,?,?,?,?)')
            .run(id, room, sourceBot, errorFingerprint(errorText), errorText, now, now)
          pattern = { id, error_text: errorText, key_at: null, wrong_set_id: null }
        }
        const inserted = this.db.prepare(`INSERT OR IGNORE INTO error_occurrences(pattern_id,room,source_bot,plan_id,card_id,error_text,at)
          VALUES(?,?,?,?,?,?,?)`).run(pattern.id, room, sourceBot, planId, cardId, errorText, now)
        if (inserted.changes !== 1) continue
        const count = this.db.prepare('SELECT COUNT(*) AS n FROM error_occurrences WHERE pattern_id=?').get(pattern.id).n
        const keyAt = pattern.key_at ?? (count >= KEY_THRESHOLD ? now : null)
        let wrongSetId = pattern.wrong_set_id
        if (count >= SET_THRESHOLD && !wrongSetId) {
          wrongSetId = randomUUID()
          this.db.prepare(`INSERT INTO error_question_sets(id,pattern_id,room,source_bot,fingerprint,error_text,occurrences,created_at)
            VALUES(?,?,?,?,?,?,?,?)`).run(wrongSetId, pattern.id, room, sourceBot, errorFingerprint(pattern.error_text), pattern.error_text, count, now)
        } else if (wrongSetId) {
          this.db.prepare('UPDATE error_question_sets SET occurrences=? WHERE id=?').run(count, wrongSetId)
        }
        this.db.prepare('UPDATE error_patterns SET occurrences=?,key_at=?,wrong_set_id=?,last_at=? WHERE id=?')
          .run(count, keyAt, wrongSetId, now, pattern.id)
        recorded.push({ patternId: pattern.id, occurrences: count, important: keyAt !== null, questionSetId: wrongSetId })
      }
      return recorded
    })
  }

  list(room) {
    if (!this.available) return []
    return this.db.prepare("SELECT * FROM error_question_sets WHERE room=? AND status<>'forgotten' ORDER BY created_at,id")
      .all(room).map(wrongSetView)
  }

  important(room) {
    if (!this.available) return []
    return this.db.prepare('SELECT id,source_bot,error_text,occurrences,key_at,wrong_set_id,last_at FROM error_patterns WHERE room=? AND key_at IS NOT NULL ORDER BY key_at,id')
      .all(room).map(row => ({ ...row, ...(row.wrong_set_id ? { questionSetId: row.wrong_set_id } : {}) }))
  }

  get(room, id) {
    if (!this.available) return null
    const row = this.db.prepare('SELECT * FROM error_question_sets WHERE room=? AND id=?').get(room, id)
    if (!row) return null
    return { ...wrongSetView(row), errorOccurrences: this.db.prepare(`SELECT plan_id,card_id,error_text,at FROM error_occurrences
      WHERE pattern_id=? ORDER BY at,plan_id,card_id`).all(row.pattern_id) }
  }

  assign(room, id, testerBot, planId, cardId) {
    if (!this.available) throw new Error('error_case_store_unavailable')
    return this.knowledge.write(() => {
      const row = this.db.prepare('SELECT * FROM error_question_sets WHERE room=? AND id=?').get(room, id)
      if (!row) throw new Error('error_question_set_not_found')
      if (row.status !== 'unassigned' || row.occurrences < SET_THRESHOLD) throw new Error('error_question_set_not_ready')
      if (testerBot === row.source_bot) throw new Error('error_test_must_use_another_bot')
      const changed = this.db.prepare(`UPDATE error_question_sets SET status='assigned',tester_bot=?,test_plan_id=?,test_card_id=?
        WHERE id=? AND status='unassigned'`).run(requiredText(testerBot, 'tester'), requiredText(planId, 'plan_id'), requiredText(cardId, 'card_id'), id)
      if (changed.changes !== 1) throw new Error('error_question_set_not_ready')
      this.db.prepare("DELETE FROM error_wakes WHERE question_set_id=? AND kind='assign'").run(id)
      return wrongSetView(this.db.prepare('SELECT * FROM error_question_sets WHERE id=?').get(id))
    })
  }

  pending(room) {
    if (!this.available) return []
    const sets = this.db.prepare("SELECT * FROM error_question_sets WHERE room=? AND status IN ('unassigned','assigned') ORDER BY created_at,id").all(room)
    return sets.map(row => {
      const kind = row.status === 'unassigned' ? 'assign' : 'accepted'
      const value = kind === 'assign' ? row.occurrences : `${row.test_plan_id}/${row.test_card_id}`
      return { kind, questionSet: wrongSetView(row), fingerprint: digest(JSON.stringify([kind, row.id, value])) }
    })
  }

  wakeKey(kind, questionSetId, fingerprint) {
    return digest(JSON.stringify([kind, questionSetId, fingerprint])).slice(0, 32)
  }

  reserveWake(room, wakeId, kind, questionSetId, fingerprint) {
    if (!this.hashing) return false
    return this.knowledge.write(() => this.db.prepare(`INSERT OR IGNORE INTO error_wakes
      (wake_id,room,kind,question_set_id,fingerprint,status,created_at) VALUES(?,?,?,?,?,'pending',?)`)
      .run(wakeId, room, kind, questionSetId, fingerprint, this.knowledge.clock()).changes === 1)
  }

  finishWake(wakeId, status) {
    if (!this.hashing) return
    this.knowledge.write(() => this.db.prepare("UPDATE error_wakes SET status=?,updated_at=? WHERE wake_id=? AND status='pending'")
      .run(status, this.knowledge.clock(), wakeId))
  }

  wake(wakeId) {
    return this.hashing ? this.db.prepare('SELECT * FROM error_wakes WHERE wake_id=?').get(wakeId) ?? null : null
  }

  wakeError(wakeId, message) {
    if (!this.hashing) return
    this.knowledge.write(() => this.db.prepare("UPDATE error_wakes SET status='unknown',error=?,updated_at=? WHERE wake_id=? AND status='pending'")
      .run(String(message).slice(0, 500), this.knowledge.clock(), wakeId))
  }

  release(room, id, planId) {
    if (!this.available) return false
    return this.knowledge.write(() => this.db.prepare(`UPDATE error_question_sets SET status='unassigned',tester_bot=NULL,test_plan_id=NULL,test_card_id=NULL
      WHERE room=? AND id=? AND status='assigned' AND test_plan_id=?`).run(room, id, planId).changes === 1)
  }

  complete(room, id, { planId, cardId, testerBot, method }) {
    if (!this.available) throw new Error('error_case_store_unavailable')
    method = requiredText(method, 'method')
    return this.knowledge.write(() => {
      const row = this.db.prepare('SELECT * FROM error_question_sets WHERE room=? AND id=?').get(room, id)
      if (!row) throw new Error('error_question_set_not_found')
      if (row.status === 'completed' && row.test_plan_id === planId && row.test_card_id === cardId
        && row.tester_bot === testerBot && row.method === method) {
        return realSetView(this.db.prepare('SELECT * FROM real_question_sets WHERE id=?').get(row.real_set_id))
      }
      if (row.status !== 'assigned' || row.test_plan_id !== planId || row.test_card_id !== cardId || row.tester_bot !== testerBot) {
        throw new Error('error_test_assignment_mismatch')
      }
      const now = this.knowledge.clock()
      const realId = randomUUID()
      this.db.prepare(`INSERT INTO real_question_sets(id,wrong_set_id,room,source_bot,fingerprint,error_text,method,created_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(realId, id, room, row.source_bot, row.fingerprint, row.error_text, method, now)
      this.db.prepare(`UPDATE error_question_sets SET status='completed',method=?,real_set_id=?,completed_at=? WHERE id=?`)
        .run(method, realId, now, id)
      this.db.prepare('DELETE FROM error_wakes WHERE question_set_id=?').run(id)
      return realSetView(this.db.prepare('SELECT * FROM real_question_sets WHERE id=?').get(realId))
    })
  }

  realSet(room, wrongSetId) {
    if (!this.available) return null
    const row = this.db.prepare('SELECT * FROM real_question_sets WHERE room=? AND wrong_set_id=?').get(room, wrongSetId)
    return row ? realSetView(row) : null
  }

  lookup(room, bot, errorText) {
    if (!this.available) return { realSet: null }
    errorText = requiredText(errorText, 'error_text')
    this.expire()
    const rows = this.db.prepare('SELECT * FROM real_question_sets WHERE room=? AND source_bot=?').all(room, bot)
    let match
    let score = 0
    for (const row of rows) {
      const current = similarity(row.error_text, errorText)
      if (current > score) { match = row; score = current }
    }
    if (!match || score < SIMILARITY_THRESHOLD) return { realSet: null }
    const now = this.knowledge.clock()
    if (!this.knowledge.readOnly) this.knowledge.write(() => this.db.prepare('UPDATE real_question_sets SET last_called_at=? WHERE id=?')
      .run(now, match.id))
    return { realSet: realSetView({ ...match, last_called_at: now }), similarity: score }
  }

  expire(now = this.knowledge.clock()) {
    if (this.knowledge.readOnly || !this.available) return []
    return this.knowledge.write(() => {
      const rows = this.db.prepare('SELECT id,wrong_set_id FROM real_question_sets WHERE COALESCE(last_called_at,created_at)<=?')
        .all(now - SET_RETENTION)
      for (const row of rows) {
        this.db.prepare('DELETE FROM real_question_sets WHERE id=?').run(row.id)
        this.db.prepare('DELETE FROM error_question_sets WHERE id=? AND real_set_id=?').run(row.wrong_set_id, row.id)
        this.db.prepare('DELETE FROM error_wakes WHERE question_set_id=?').run(row.wrong_set_id)
        this.db.prepare('UPDATE error_patterns SET wrong_set_id=NULL WHERE wrong_set_id=?').run(row.wrong_set_id)
      }
      return rows.map(row => ({ id: row.id, forgotten: true }))
    })
  }
}
