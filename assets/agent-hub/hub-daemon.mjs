#!/usr/bin/env node
// Agent Room daemon —— 一台机器上多个 CLI agent（DSH / Codex / 豆包 / 人）共用一套「聊天室」。
// 存储: node:sqlite (WAL)。传输: HTTP + SSE，只监听 127.0.0.1。
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, statSync, createReadStream } from 'node:fs'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOME = process.env.HUB_HOME || path.join(homedir(), '.agent-hub')
const PORT = Number(process.env.HUB_PORT || 8793)
const HOST = process.env.HUB_HOST || '127.0.0.1'
const DB_PATH = path.join(HOME, 'hub.db')
const IS_NEW_DB = !existsSync(DB_PATH)
const TOKEN_PATH = path.join(HOME, 'token')

mkdirSync(HOME, { recursive: true })
if (!existsSync(TOKEN_PATH)) {
  writeFileSync(TOKEN_PATH, randomBytes(24).toString('hex'), { mode: 0o600 })
  try { chmodSync(TOKEN_PATH, 0o600) } catch {}
}
const TOKEN = readFileSync(TOKEN_PATH, 'utf8').trim()
const CFG_PATH = path.join(HOME, 'config.json')
/** ~/.agent-hub/config.json —— hub config set 写、daemon 每次派活前读，改完不用重启。 */
function cfg() {
  try { return JSON.parse(readFileSync(CFG_PATH, 'utf8')) } catch { return {} }
}

/**
 * 派活时的上下文策略，全部可在 ~/.agent-hub/config.json 里改，off / 0 / all 表示不限：
 *   context_window      带多少条房间消息进 prompt（默认 24）
 *   context_char_limit  单条消息截断字符数（默认 400）
 *   reply_hint          提示词里的回复字数上限（默认 200）
 *   reply_max           落库时的回复截断字符数（默认 8000）
 */
function policy() {
  const c = cfg()
  const pick = (keys, dflt) => {
    let v
    for (const k of keys) if (c[k] !== undefined) { v = c[k]; break }
    if (v === undefined) return dflt
    if (v === false || v === 0 || v === '0' || v === '' || /^(off|all|none|full|unlimited)$/i.test(String(v))) return 0
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : dflt
  }
  return {
    contextWindow: pick(['context_window', 'contextWindow'], 24),
    contextChars: pick(['context_char_limit', 'contextCharLimit'], 400),
    replyHint: pick(['reply_hint', 'replyHint'], 200),
    replyMax: pick(['reply_max', 'replyMax'], 8000),
  }
}

const db = new DatabaseSync(DB_PATH)
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS rooms (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  topic      TEXT,
  members    TEXT NOT NULL DEFAULT '[]',
  created_ts TEXT NOT NULL,
  stage      TEXT NOT NULL DEFAULT '立项',
  lifecycle  TEXT NOT NULL DEFAULT '待评估',
  owner      TEXT NOT NULL DEFAULT '',
  level      TEXT NOT NULL DEFAULT '未分级',
  parent_id  TEXT NOT NULL DEFAULT '',
  agent_id   TEXT NOT NULL DEFAULT '',
  goal       TEXT NOT NULL DEFAULT '',
  due_date   TEXT NOT NULL DEFAULT '',
  parent_task_id TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS messages (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  room    TEXT NOT NULL,
  ts      TEXT NOT NULL,
  agent   TEXT NOT NULL,
  kind    TEXT NOT NULL DEFAULT 'say',
  body    TEXT NOT NULL,
  meta    TEXT,
  edited  TEXT
);
CREATE INDEX IF NOT EXISTS idx_msg_room ON messages(room, id);

CREATE TABLE IF NOT EXISTS agents (
  name      TEXT PRIMARY KEY,
  tool      TEXT,
  status    TEXT NOT NULL DEFAULT 'idle',
  last_seen TEXT NOT NULL,
  meta      TEXT
);

CREATE TABLE IF NOT EXISTS cursors (
  room  TEXT NOT NULL,
  agent TEXT NOT NULL,
  last_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room, agent)
);

CREATE TABLE IF NOT EXISTS project_stages (
  room         TEXT NOT NULL,
  stage        TEXT NOT NULL,
  start_date   TEXT NOT NULL DEFAULT '',
  end_date     TEXT NOT NULL DEFAULT '',
  progress     INTEGER NOT NULL DEFAULT 0,
  modules      TEXT NOT NULL DEFAULT '[]',
  updated_ts   TEXT NOT NULL,
  PRIMARY KEY (room, stage)
);
CREATE TABLE IF NOT EXISTS project_tasks (
  id          TEXT PRIMARY KEY,
  room        TEXT NOT NULL,
  stage       TEXT NOT NULL,
  title       TEXT NOT NULL,
  module      TEXT NOT NULL DEFAULT '任务',
  status      TEXT NOT NULL DEFAULT '未完成',
  priority    TEXT NOT NULL DEFAULT '普通',
  owner       TEXT NOT NULL DEFAULT '',
  creator     TEXT NOT NULL DEFAULT 'yg',
  due_date    TEXT NOT NULL DEFAULT '',
  created_ts  TEXT NOT NULL,
  updated_ts  TEXT NOT NULL,
  executor    TEXT NOT NULL DEFAULT '',
  auditor     TEXT NOT NULL DEFAULT 'codex',
  approver    TEXT NOT NULL DEFAULT 'gemini',
  delivery_status TEXT NOT NULL DEFAULT 'draft',
  active_submission_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_project_tasks_room ON project_tasks(room, stage, created_ts);
CREATE TABLE IF NOT EXISTS agent_sessions (
  room          TEXT NOT NULL,
  agent         TEXT NOT NULL,
  adapter       TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',
  generation    INTEGER NOT NULL DEFAULT 1,
  context_tokens INTEGER NOT NULL DEFAULT 0,
  created_ts    TEXT NOT NULL,
  last_used_ts  TEXT NOT NULL,
  PRIMARY KEY (room, agent)
);

CREATE TABLE IF NOT EXISTS task_submissions (
  id           TEXT PRIMARY KEY,
  task_id      TEXT NOT NULL,
  version      INTEGER NOT NULL,
  submitted_by TEXT NOT NULL,
  summary      TEXT NOT NULL,
  test_report  TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'submitted',
  created_ts   TEXT NOT NULL,
  UNIQUE(task_id, version)
);
CREATE INDEX IF NOT EXISTS idx_task_submissions_task ON task_submissions(task_id, version);

CREATE TABLE IF NOT EXISTS task_reviews (
  id            TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL,
  task_id       TEXT NOT NULL,
  role          TEXT NOT NULL,
  reviewer      TEXT NOT NULL,
  verdict       TEXT NOT NULL,
  body          TEXT NOT NULL,
  created_ts    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_reviews_submission ON task_reviews(submission_id, created_ts);

CREATE TABLE IF NOT EXISTS task_artifacts (
  id            TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL,
  task_id       TEXT NOT NULL,
  name          TEXT NOT NULL,
  path          TEXT NOT NULL,
  size          INTEGER NOT NULL,
  sha256        TEXT NOT NULL,
  created_ts    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_artifacts_submission ON task_artifacts(submission_id);
`)

// 老房间数据库原地升级，不删消息、不重建项目。
const roomColumns = new Set(db.prepare('PRAGMA table_info(rooms)').all().map((c) => c.name))
for (const [name, definition] of [
  ['stage', "TEXT NOT NULL DEFAULT '立项'"],
  ['lifecycle', "TEXT NOT NULL DEFAULT '待评估'"],
  ['owner', "TEXT NOT NULL DEFAULT ''"],
  ['level', "TEXT NOT NULL DEFAULT '未分级'"],
  ['parent_id', "TEXT NOT NULL DEFAULT ''"],
  ['agent_id', "TEXT NOT NULL DEFAULT ''"],
  ['goal', "TEXT NOT NULL DEFAULT ''"],
  ['due_date', "TEXT NOT NULL DEFAULT ''"],
  ['parent_task_id', "TEXT NOT NULL DEFAULT ''"],
]) {
  if (!roomColumns.has(name)) db.exec(`ALTER TABLE rooms ADD COLUMN ${name} ${definition}`)
}
const taskColumns = new Set(db.prepare('PRAGMA table_info(project_tasks)').all().map((c) => c.name))
for (const [name, definition] of [
  ['executor', "TEXT NOT NULL DEFAULT ''"],
  ['auditor', "TEXT NOT NULL DEFAULT 'codex'"],
  ['approver', "TEXT NOT NULL DEFAULT 'gemini'"],
  ['delivery_status', "TEXT NOT NULL DEFAULT 'draft'"],
  ['active_submission_id', "TEXT NOT NULL DEFAULT ''"],
]) {
  if (!taskColumns.has(name)) db.exec(`ALTER TABLE project_tasks ADD COLUMN ${name} ${definition}`)
}
db.prepare("UPDATE project_tasks SET executor = owner WHERE executor = '' AND owner IN ('codex','doubao','dsh-worker','gemini','workbuddy','custom','antigravity','yg')").run()
db.prepare("UPDATE project_tasks SET delivery_status = 'delivered' WHERE status = '已完成' AND delivery_status = 'draft'").run()

const now = () => new Date().toISOString()
const j = (v) => (v == null ? null : JSON.stringify(v))
const parse = (s) => { try { return s ? JSON.parse(s) : null } catch { return null } }
for (const room of db.prepare("SELECT id, members FROM rooms WHERE parent_id = ''").all()) {
  const members = parse(room.members) || []
  const next = [...new Set([...members, 'codex', 'gemini', 'antigravity'])]
  if (next.length !== members.length) db.prepare('UPDATE rooms SET members = ? WHERE id = ?').run(j(next), room.id)
}

/* --------------------------------- rooms --------------------------------- */

const STAGES = ['立项', '需求', '开发', '测试', '交付', '跟进']
const LIFECYCLES = ['待评估', '已立项', '已交付', '已废弃']
const PROJECT_AGENTS = {
  codex: 'Codex', doubao: '豆包', 'dsh-worker': 'DSH 分身',
  gemini: 'Gemini', antigravity: 'Antigravity', workbuddy: 'WorkBuddy', custom: '自定义 CLI',
}
function validAssignedAgent(value, required = false) {
  const agent = String(value || '').trim()
  if (!agent && !required) return ''
  if (!PROJECT_AGENTS[agent]) throw Object.assign(new Error(`负责智能体必须是：${Object.keys(PROJECT_AGENTS).join(' / ')}`), { code: 400 })
  return agent
}
function validStage(value) {
  const stage = String(value || '立项').trim()
  if (!STAGES.includes(stage)) throw Object.assign(new Error(`阶段必须是：${STAGES.join(' / ')}`), { code: 400 })
  return stage
}
function validLifecycle(value) {
  const lifecycle = String(value || '待评估').trim()
  if (!LIFECYCLES.includes(lifecycle)) throw Object.assign(new Error(`生命周期必须是：${LIFECYCLES.join(' / ')}`), { code: 400 })
  return lifecycle
}

// 参照飞书空间的工作项裁剪：每个项目独立选择模块，默认只启用精简常用项。
const STAGE_MODULES = {
  立项: ['项目目标', '负责人', '项目分级', '里程碑'],
  需求: ['需求管理', '验收标准', '变更管理'],
  开发: ['任务', '迭代管理', '工时管理'],
  测试: ['测试计划', '测试用例', '执行用例', '缺陷管理'],
  交付: ['项目交付管理', '交付物', '版本管理'],
  跟进: ['反馈管理', '风险管理', '变更管理'],
}
const DEFAULT_STAGE_MODULES = {
  立项: ['项目目标', '负责人', '项目分级'],
  需求: ['需求管理', '验收标准'],
  开发: ['任务'],
  测试: ['测试计划', '缺陷管理'],
  交付: ['项目交付管理', '交付物'],
  跟进: ['反馈管理', '风险管理'],
}

function stageRow(room, stage, row = null) {
  return {
    room, stage,
    start_date: row?.start_date || '',
    end_date: row?.end_date || '',
    progress: Number(row?.progress) || 0,
    modules: row ? (parse(row.modules) || []) : [...DEFAULT_STAGE_MODULES[stage]],
    updated_ts: row?.updated_ts || null,
  }
}

function listProjectStages(room) {
  if (!getRoom(room)) throw Object.assign(new Error('项目不存在'), { code: 404 })
  const rows = new Map(db.prepare('SELECT * FROM project_stages WHERE room = ?').all(room).map((r) => [r.stage, r]))
  return STAGES.map((stage) => stageRow(room, stage, rows.get(stage)))
}

function validDate(value, label) {
  const date = String(value || '').trim()
  if (!date) return ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Object.assign(new Error(`${label}格式应为 YYYY-MM-DD`), { code: 400 })
  const parsed = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw Object.assign(new Error(`${label}不是有效日期`), { code: 400 })
  }
  return date
}

function updateProjectStage({ room, stage, start_date, end_date, progress, modules }) {
  stage = validStage(stage)
  const current = listProjectStages(room).find((r) => r.stage === stage)
  const nextStart = start_date === undefined ? current.start_date : validDate(start_date, '开始日期')
  const nextEnd = end_date === undefined ? current.end_date : validDate(end_date, '结束日期')
  if (nextStart && nextEnd && nextStart > nextEnd) throw Object.assign(new Error('结束日期不能早于开始日期'), { code: 400 })
  const nextProgress = progress === undefined ? current.progress : Number(progress)
  if (!Number.isInteger(nextProgress) || nextProgress < 0 || nextProgress > 100) {
    throw Object.assign(new Error('进度必须是 0 到 100 的整数'), { code: 400 })
  }
  let nextModules = current.modules
  if (modules !== undefined) {
    if (!Array.isArray(modules)) throw Object.assign(new Error('模块必须是数组'), { code: 400 })
    nextModules = [...new Set(modules.map((m) => String(m).trim()).filter(Boolean))]
    if (nextModules.some((m) => !STAGE_MODULES[stage].includes(m))) {
      throw Object.assign(new Error(`${stage}包含不支持的模块`), { code: 400 })
    }
  }
  db.prepare(`INSERT INTO project_stages (room, stage, start_date, end_date, progress, modules, updated_ts)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(room, stage) DO UPDATE SET start_date=excluded.start_date, end_date=excluded.end_date,
      progress=excluded.progress, modules=excluded.modules, updated_ts=excluded.updated_ts`)
    .run(room, stage, nextStart, nextEnd, nextProgress, j(nextModules), now())
  return stageRow(room, stage, db.prepare('SELECT * FROM project_stages WHERE room = ? AND stage = ?').get(room, stage))
}

const TASK_STATUSES = ['未完成', '进行中', '已完成']
const TASK_PRIORITIES = ['较低', '普通', '较高', '紧急']
const DELIVERY_STATUSES = ['draft', 'submitted', 'audit_approved', 'changes_requested', 'delivered']
const ACTOR_ALIASES = { '豆包': 'doubao', 'deepseek': 'dsh-worker', dsh: 'dsh-worker', lead: 'dsh-worker', 'codex-main': 'codex', 'gemini-cli': 'gemini', '你': 'yg' }
function actorId(value) {
  const raw = String(value || 'yg').trim()
  return ACTOR_ALIASES[raw] || ACTOR_ALIASES[raw.toLowerCase()] || raw.toLowerCase()
}
function validDeliveryAgent(value, fallback, label, allowHuman = false) {
  const agent = actorId(value ?? fallback)
  if (allowHuman && agent === 'yg') return agent
  if (!PROJECT_AGENTS[agent]) throw Object.assign(new Error(`${label}必须是：${Object.keys(PROJECT_AGENTS).join(' / ')}${allowHuman ? ' / yg' : ''}`), { code: 400 })
  return agent
}
function taskById(id) {
  const task = db.prepare('SELECT * FROM project_tasks WHERE id = ?').get(id)
  if (!task) throw Object.assign(new Error('任务不存在'), { code: 404 })
  return task
}
function validChoice(value, allowed, fallback, label) {
  const next = String(value ?? fallback).trim() || fallback
  if (!allowed.includes(next)) throw Object.assign(new Error(`${label}必须是：${allowed.join(' / ')}`), { code: 400 })
  return next
}
function validTaskModule(stage, value) {
  const module = String(value || DEFAULT_STAGE_MODULES[stage][0]).trim()
  if (!STAGE_MODULES[stage].includes(module)) throw Object.assign(new Error(`${stage}不支持模块「${module}」`), { code: 400 })
  return module
}
function listTasks(room) {
  if (!getRoom(room)) throw Object.assign(new Error('项目不存在'), { code: 404 })
  return db.prepare('SELECT * FROM project_tasks WHERE room = ? ORDER BY created_ts ASC').all(room)
}
function createTask({ room, stage, title, module, status, priority, owner, creator, due_date, executor, auditor, approver }) {
  const project = getRoom(room)
  if (!project) throw Object.assign(new Error('项目不存在'), { code: 404 })
  stage = validStage(stage)
  title = String(title || '').trim()
  if (!title) throw Object.assign(new Error('任务标题不能为空'), { code: 400 })
  if (title.length > 120) throw Object.assign(new Error('任务标题不能超过 120 个字符'), { code: 400 })
  const nextStatus = validChoice(status, TASK_STATUSES, '未完成', '任务状态')
  if (nextStatus === '已完成') throw Object.assign(new Error('新任务不能直接完成：必须提交交付物，经 Codex 审计和 Gemini 终审'), { code: 409 })
  const nextExecutor = validDeliveryAgent(executor, project.parent_id ? project.agent_id : 'yg', '执行人', true)
  const nextAuditor = validDeliveryAgent(auditor, 'codex', '审计人')
  const nextApprover = validDeliveryAgent(approver, 'gemini', '终审负责人')
  if (nextAuditor === nextApprover) throw Object.assign(new Error('审计人与终审负责人不能是同一个智能体'), { code: 400 })
  const id = 'task-' + randomUUID()
  const ts = now()
  db.prepare(`INSERT INTO project_tasks
    (id, room, stage, title, module, status, priority, owner, creator, due_date, created_ts, updated_ts, executor, auditor, approver, delivery_status, active_submission_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft','')`)
    .run(id, room, stage, title, validTaskModule(stage, module), nextStatus,
      validChoice(priority, TASK_PRIORITIES, '普通', '优先级'), String(owner ?? (project.parent_id ? project.owner : '')).trim().slice(0, 80),
      String(creator || 'yg').trim().slice(0, 40) || 'yg', validDate(due_date, '截止日期'), ts, ts,
      nextExecutor, nextAuditor, nextApprover)
  addMessage({ room, agent: 'hub', kind: 'task_activity', body: `你 创建了任务「${title}」；执行：${nextExecutor} / 审计：${nextAuditor} / 终审：${nextApprover}`, meta: { task_id: id } })
  return taskById(id)
}
function updateTask(id, payload) {
  const current = taskById(id)
  const stage = payload.stage === undefined ? current.stage : validStage(payload.stage)
  const title = payload.title === undefined ? current.title : String(payload.title).trim()
  if (!title) throw Object.assign(new Error('任务标题不能为空'), { code: 400 })
  if (title.length > 120) throw Object.assign(new Error('任务标题不能超过 120 个字符'), { code: 400 })
  const module = payload.module === undefined
    ? (STAGE_MODULES[stage].includes(current.module) ? current.module : DEFAULT_STAGE_MODULES[stage][0])
    : validTaskModule(stage, payload.module)
  const nextStatus = validChoice(payload.status, TASK_STATUSES, current.status, '任务状态')
  if (current.delivery_status === 'delivered' && nextStatus !== '已完成') throw Object.assign(new Error('已交付任务的审批记录不可回退；请另建后续任务'), { code: 409 })
  if (nextStatus === '已完成' && current.delivery_status !== 'delivered') {
    throw Object.assign(new Error('禁止绕过交付门禁：须由执行人提交，Codex 审计通过，再由 Gemini 终审通过'), { code: 409 })
  }
  const submissionCount = db.prepare('SELECT COUNT(*) c FROM task_submissions WHERE task_id = ?').get(id).c
  const executor = validDeliveryAgent(payload.executor, current.executor || (getRoom(current.room)?.agent_id || 'yg'), '执行人', true)
  const auditor = validDeliveryAgent(payload.auditor, current.auditor || 'codex', '审计人')
  const approver = validDeliveryAgent(payload.approver, current.approver || 'gemini', '终审负责人')
  if (auditor === approver) throw Object.assign(new Error('审计人与终审负责人不能是同一个智能体'), { code: 400 })
  if (submissionCount && (executor !== current.executor || auditor !== current.auditor || approver !== current.approver)) {
    throw Object.assign(new Error('已有提交记录后不能更换执行、审计或终审角色；请保留原审批链'), { code: 409 })
  }
  db.prepare(`UPDATE project_tasks SET stage=?, title=?, module=?, status=?, priority=?, owner=?, due_date=?, executor=?, auditor=?, approver=?, updated_ts=? WHERE id=?`)
    .run(stage, title, module, nextStatus,
      validChoice(payload.priority, TASK_PRIORITIES, current.priority, '优先级'),
      payload.owner === undefined ? current.owner : String(payload.owner).trim().slice(0, 80),
      payload.due_date === undefined ? current.due_date : validDate(payload.due_date, '截止日期'),
      executor, auditor, approver, now(), id)
  const next = taskById(id)
  const changed = ['stage', 'title', 'module', 'status', 'priority', 'owner', 'due_date', 'executor', 'auditor', 'approver'].some((key) => next[key] !== current[key])
  if (changed) {
    const body = next.status !== current.status
      ? `任务状态从「${current.status}」改为「${next.status}」`
      : next.stage !== current.stage
        ? `任务从「${current.stage}」移动到「${next.stage}」`
        : `任务「${next.title}」的详情已更新`
    addMessage({ room: next.room, agent: 'hub', kind: 'task_activity', body, meta: { task_id: id } })
  }
  return next
}

function listTaskComments(id) {
  const task = db.prepare('SELECT * FROM project_tasks WHERE id = ?').get(id)
  if (!task) throw Object.assign(new Error('任务不存在'), { code: 404 })
  const childRooms = db.prepare('SELECT id FROM rooms WHERE parent_task_id = ?').all(id)
  const roomIds = [...new Set([task.room, ...childRooms.map((r) => r.id)])]
  return roomIds.flatMap((room) => listMessages({ room, limit: 2000 }))
    .filter((m) => m.meta?.task_id === id)
    .sort((a, b) => Number(a.id) - Number(b.id))
}

async function addTaskComment(id, { body, from = 'yg', subproject_id = '' }) {
  const task = db.prepare('SELECT * FROM project_tasks WHERE id = ?').get(id)
  if (!task) throw Object.assign(new Error('任务不存在'), { code: 404 })
  const room = getRoom(task.room)
  let targetRoom = room
  if (!room?.parent_id) {
    targetRoom = getRoom(String(subproject_id || '').trim())
    if (!targetRoom || targetRoom.parent_id !== task.room || targetRoom.parent_task_id !== id) {
      throw Object.assign(new Error('请先在当前主任务下创建子项目，再选择负责智能体沟通'), { code: 400 })
    }
  }
  const text = String(body || '').trim()
  if (!text) throw Object.assign(new Error('沟通内容不能为空'), { code: 400 })
  if (text.length > 4000) throw Object.assign(new Error('单条沟通内容不能超过 4000 个字符'), { code: 400 })
  const comment = addMessage({ room: targetRoom.id, agent: String(from || 'yg').slice(0, 40), kind: 'task_comment', body: text, meta: { task_id: id, subproject_id: targetRoom.parent_id ? targetRoom.id : undefined } })
  const ticket = await ask({
    room: targetRoom.id, to: targetRoom.agent_id, from,
    text: `子项目任务「${task.title}」（${task.stage} / ${task.module}）的新沟通：\n${text}\n请围绕这个任务回复；如需修改任务，请说明建议，不要假装已经修改。`,
    subproject: targetRoom.id, taskId: id, thread: true,
  })
  return { comment, ticket }
}

function submissionById(id) {
  const submission = db.prepare('SELECT * FROM task_submissions WHERE id = ?').get(id)
  if (!submission) throw Object.assign(new Error('提交版本不存在'), { code: 404 })
  return submission
}

function artifactView(a) {
  return { id: a.id, submission_id: a.submission_id, task_id: a.task_id, name: a.name, path: a.path, size: a.size, sha256: a.sha256, created_ts: a.created_ts, download_url: `/api/artifacts/${encodeURIComponent(a.id)}/download` }
}

function deliveryView(taskId) {
  const task = taskById(taskId)
  const submissions = db.prepare('SELECT * FROM task_submissions WHERE task_id = ? ORDER BY version ASC').all(taskId).map((s) => ({
    ...s,
    artifacts: db.prepare('SELECT * FROM task_artifacts WHERE submission_id = ? ORDER BY created_ts ASC, id ASC').all(s.id).map(artifactView),
    reviews: db.prepare('SELECT * FROM task_reviews WHERE submission_id = ? ORDER BY created_ts ASC').all(s.id),
  }))
  return {
    task,
    submissions,
    current: submissions.find((s) => s.id === task.active_submission_id) || null,
    gate: { executor: task.executor, auditor: task.auditor, approver: task.approver, delivered: task.delivery_status === 'delivered' },
  }
}

function deliveryCommand(action, submission, task) {
  const node = `"${process.execPath}"`
  const cli = `"${path.join(HERE, 'hub.mjs')}"`
  const role = action === 'review' ? task.auditor : task.approver
  return `& ${node} ${cli} ${action} "${submission.id}" --as ${role} --verdict pass --text "填写真实结论"`
}

async function notifyDelivery(task, submission, to, action) {
  if (!PROJECT_AGENTS[to]) return null
  if (!['review', 'approve'].includes(action)) {
    const delivered = action === 'delivered'
    const text = delivered
      ? `【交付完成通知】任务「${task.title}」的 v${submission.version} 已通过 Codex 审计和 Gemini 终审，任务ID：${task.id}，提交ID：${submission.id}。请读取任务时间线确认结果，不需要重复审批。`
      : `【退回修改通知】任务「${task.title}」的 v${submission.version} 已被退回。任务ID：${task.id}，提交ID：${submission.id}。请读取任务时间线中的审计/终审意见，修改后提交新版本；新版本必须重新经过 Codex 审计和 Gemini 终审，不能直接把任务标为完成。`
    return ask({ room: task.room, to, text, from: 'hub', taskId: task.id, thread: true })
  }
  const view = deliveryView(task.id)
  const current = view.submissions.find((s) => s.id === submission.id)
  const files = current?.artifacts?.map((a) => `${a.name} | ${a.path} | sha256=${a.sha256}`).join('\n') || '无'
  const isAudit = action === 'review'
  const text = `【${isAudit ? 'Codex 审计任务' : 'Gemini 终审任务'}】任务「${task.title}」已到达你的审批环节。\n任务ID：${task.id}\n提交ID：${submission.id}（v${submission.version}）\n执行人：${submission.submitted_by}\n交付说明：${submission.summary}\n测试/验证：${submission.test_report || '未填写'}\n交付物：\n${files}\n\n请先读取任务时间线和实际交付物，不能只看状态。${isAudit ? '你是审计人，只能审计；通过后由 Gemini 终审。' : '你是上级负责人，Codex 已审计通过；你拥有最终通过或退回权力。'}\n实际判定请调用 agent_room MCP 的 ${isAudit ? 'task_review' : 'task_approve'}，或在本机 PowerShell 执行：\n${deliveryCommand(action, submission, task)}\n不通过时把 --verdict 改为 reject，并在 --text 写明退回原因。不要只在聊天里声称已验收。`
  return ask({ room: task.room, to, text, from: 'hub', taskId: task.id, thread: true })
}

function registerArtifacts(taskId, submissionId, artifacts, ts) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) throw Object.assign(new Error('至少登记一个真实交付物文件'), { code: 400 })
  if (artifacts.length > 20) throw Object.assign(new Error('每次最多提交 20 个交付物'), { code: 400 })
  return artifacts.map((item) => {
    const input = typeof item === 'string' ? { path: item } : (item || {})
    const filePath = path.resolve(String(input.path || input.file || '').trim())
    if (!filePath || !existsSync(filePath) || !statSync(filePath).isFile()) throw Object.assign(new Error(`交付物不是可读文件：${input.path || input.file || '(空路径)'}`), { code: 400 })
    const stat = statSync(filePath)
    if (stat.size > 100 * 1024 * 1024) throw Object.assign(new Error(`单个交付物不能超过 100MB：${filePath}`), { code: 400 })
    const name = String(input.name || path.basename(filePath)).trim().slice(0, 180) || path.basename(filePath)
    const id = 'artifact-' + randomUUID()
    const sha256 = createHash('sha256').update(readFileSync(filePath)).digest('hex')
    db.prepare(`INSERT INTO task_artifacts (id, submission_id, task_id, name, path, size, sha256, created_ts) VALUES (?,?,?,?,?,?,?,?)`)
      .run(id, submissionId, taskId, name, filePath, stat.size, sha256, ts)
    return db.prepare('SELECT * FROM task_artifacts WHERE id = ?').get(id)
  })
}

async function submitDelivery(taskId, { from = 'yg', summary, test_report = '', artifacts = [] }) {
  const task = taskById(taskId)
  const actor = actorId(from)
  const room = getRoom(task.room)
  const expected = task.executor || room?.agent_id || 'yg'
  if (actor !== expected) throw Object.assign(new Error(`只有指定执行人 ${expected} 能提交本任务；当前身份为 ${actor}`), { code: 403 })
  if (task.delivery_status === 'delivered') throw Object.assign(new Error('任务已交付，不能覆盖已通过的审批链'), { code: 409 })
  if (['submitted', 'audit_approved'].includes(task.delivery_status)) throw Object.assign(new Error('当前提交仍在审批中；如需修改，请先由审计人或负责人退回'), { code: 409 })
  const text = String(summary || '').trim()
  if (!text) throw Object.assign(new Error('交付说明不能为空'), { code: 400 })
  const id = 'submission-' + randomUUID()
  const ts = now()
  const version = (db.prepare('SELECT MAX(version) v FROM task_submissions WHERE task_id = ?').get(taskId).v || 0) + 1
  db.exec('BEGIN')
  let savedArtifacts
  try {
    db.prepare(`INSERT INTO task_submissions (id, task_id, version, submitted_by, summary, test_report, status, created_ts) VALUES (?,?,?,?,?,?, 'submitted', ?)`)
      .run(id, taskId, version, actor, text.slice(0, 12000), String(test_report || '').slice(0, 12000), ts)
    savedArtifacts = registerArtifacts(taskId, id, artifacts, ts)
    db.prepare("UPDATE project_tasks SET status='进行中', delivery_status='submitted', active_submission_id=?, updated_ts=? WHERE id=?").run(id, ts, taskId)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  addMessage({ room: task.room, agent: actor, kind: 'delivery_submitted', body: `【交付提交 v${version}】${text}\n验证：${String(test_report || '未填写')}\n交付物：${savedArtifacts.map((a) => a.name).join('、')}\n下一关：${task.auditor} 审计；${task.approver} 终审。`, meta: { task_id: taskId, submission_id: id, version, event_type: 'submitted', recipients: [task.auditor, task.approver], artifacts: savedArtifacts.map(artifactView) } })
  const ticket = await notifyDelivery(task, { id, version, submitted_by: actor, summary: text, test_report }, task.auditor, 'review')
  return { ...deliveryView(taskId), notification_ticket: ticket }
}

async function reviewDelivery(submissionId, { from, verdict, body }) {
  const submission = submissionById(submissionId)
  const task = taskById(submission.task_id)
  const actor = actorId(from)
  if (actor !== task.auditor) throw Object.assign(new Error(`只有指定审计人 ${task.auditor} 能审计；当前身份为 ${actor}`), { code: 403 })
  if (task.active_submission_id !== submissionId || task.delivery_status !== 'submitted') throw Object.assign(new Error('该版本不在待审计状态，不能重复或越级审计'), { code: 409 })
  const decision = String(verdict || '').toLowerCase()
  if (!['pass', 'reject'].includes(decision)) throw Object.assign(new Error('审计 verdict 必须是 pass 或 reject'), { code: 400 })
  const text = String(body || '').trim()
  if (!text) throw Object.assign(new Error('审计结论不能为空'), { code: 400 })
  const ts = now()
  const passed = decision === 'pass'
  db.exec('BEGIN')
  try {
    db.prepare('INSERT INTO task_reviews (id, submission_id, task_id, role, reviewer, verdict, body, created_ts) VALUES (?,?,?,?,?,?,?,?)')
      .run('review-' + randomUUID(), submissionId, task.id, 'audit', actor, decision, text.slice(0, 12000), ts)
    db.prepare('UPDATE task_submissions SET status = ? WHERE id = ?').run(passed ? 'audit_approved' : 'audit_rejected', submissionId)
    db.prepare('UPDATE project_tasks SET delivery_status = ?, updated_ts = ? WHERE id = ?').run(passed ? 'audit_approved' : 'changes_requested', ts, task.id)
    db.exec('COMMIT')
  } catch (error) { db.exec('ROLLBACK'); throw error }
  addMessage({ room: task.room, agent: actor, kind: 'delivery_audit', body: `【Codex 审计 · ${passed ? '通过' : '退回'} · v${submission.version}】${text}${passed ? `\n下一关：${task.approver} 终审。` : '\n已退回执行人修改后重新提交。'}`, meta: { task_id: task.id, submission_id: submissionId, version: submission.version, event_type: passed ? 'audit_passed' : 'audit_rejected', verdict: decision, recipients: [task.approver, submission.submitted_by] } })
  const ticket = passed
    ? await notifyDelivery(task, submission, task.approver, 'approve')
    : await notifyDelivery(task, submission, submission.submitted_by, 'revise')
  return { ...deliveryView(task.id), notification_ticket: ticket }
}

async function approveDelivery(submissionId, { from, verdict, body }) {
  const submission = submissionById(submissionId)
  const task = taskById(submission.task_id)
  const actor = actorId(from)
  if (actor !== task.approver) throw Object.assign(new Error(`只有上级负责人 ${task.approver} 能终审；当前身份为 ${actor}`), { code: 403 })
  if (task.active_submission_id !== submissionId || !['submitted', 'audit_approved'].includes(task.delivery_status)) throw Object.assign(new Error('该版本不在可终审状态'), { code: 409 })
  const decision = String(verdict || '').toLowerCase()
  if (!['pass', 'reject'].includes(decision)) throw Object.assign(new Error('终审 verdict 必须是 pass 或 reject'), { code: 400 })
  if (decision === 'pass' && task.delivery_status !== 'audit_approved') throw Object.assign(new Error('Codex 尚未审计通过，负责人可以退回但不能越级判定交付'), { code: 409 })
  const text = String(body || '').trim()
  if (!text) throw Object.assign(new Error('终审结论不能为空'), { code: 400 })
  const ts = now()
  const passed = decision === 'pass'
  db.exec('BEGIN')
  try {
    db.prepare('INSERT INTO task_reviews (id, submission_id, task_id, role, reviewer, verdict, body, created_ts) VALUES (?,?,?,?,?,?,?,?)')
      .run('review-' + randomUUID(), submissionId, task.id, 'approval', actor, decision, text.slice(0, 12000), ts)
    db.prepare('UPDATE task_submissions SET status = ? WHERE id = ?').run(passed ? 'delivered' : 'owner_rejected', submissionId)
    db.prepare('UPDATE project_tasks SET status = ?, stage = ?, delivery_status = ?, updated_ts = ? WHERE id = ?')
      .run(passed ? '已完成' : '进行中', passed ? '交付' : task.stage, passed ? 'delivered' : 'changes_requested', ts, task.id)
    db.exec('COMMIT')
  } catch (error) { db.exec('ROLLBACK'); throw error }
  addMessage({ room: task.room, agent: actor, kind: 'delivery_approval', body: `【Gemini 终审 · ${passed ? '判定交付' : '退回'} · v${submission.version}】${text}${passed ? '\n审计与终审均已完成，本任务通关。' : '\n已退回执行人，修改后须重新提交并再次审计。'}`, meta: { task_id: task.id, submission_id: submissionId, version: submission.version, event_type: passed ? 'delivered' : 'approval_rejected', verdict: decision, recipients: [task.auditor, submission.submitted_by] } })
  const ticket = passed
    ? null
    : await notifyDelivery(task, submission, submission.submitted_by, 'revise')
  return { ...deliveryView(task.id), notification_ticket: ticket }
}

function artifactById(id) {
  const artifact = db.prepare('SELECT * FROM task_artifacts WHERE id = ?').get(id)
  if (!artifact) throw Object.assign(new Error('交付物不存在'), { code: 404 })
  if (!existsSync(artifact.path) || !statSync(artifact.path).isFile()) throw Object.assign(new Error('交付物原文件已移动或删除，无法下载'), { code: 410 })
  return artifact
}

function listRooms() {
  return db.prepare('SELECT * FROM rooms ORDER BY created_ts ASC').all().map((r) => ({
    ...r, members: parse(r.members) || [],
    messages: db.prepare('SELECT COUNT(*) c FROM messages WHERE room = ?').get(r.id).c,
    last: db.prepare('SELECT ts, agent, body FROM messages WHERE room = ? ORDER BY id DESC LIMIT 1').get(r.id) ?? null,
  }))
}

function ensureRoom({ id, name, topic, members, stage, lifecycle, owner, level, parent_id = '', parent_task_id = '', agent_id = '', goal = '', due_date = '' }) {
  const rid = String(id || '').trim() || 'room-' + randomBytes(2).toString('hex')
  const exists = db.prepare('SELECT * FROM rooms WHERE id = ?').get(rid)
  if (!exists) {
    const nextName = String(name || rid).trim()
    if (nextName.length > 80) throw Object.assign(new Error('项目名称不能超过 80 个字符'), { code: 400 })
    parent_id = String(parent_id || '').trim()
    parent_task_id = String(parent_task_id || '').trim()
    let parentTask = null
    if (parent_id) {
      const parent = getRoom(parent_id)
      if (!parent) throw Object.assign(new Error('主项目不存在'), { code: 404 })
      if (parent.parent_id) throw Object.assign(new Error('目前只支持主项目 → 子项目两级结构'), { code: 400 })
      if (!parent_task_id) throw Object.assign(new Error('子项目必须归属于一条主任务'), { code: 400 })
      parentTask = db.prepare('SELECT * FROM project_tasks WHERE id = ?').get(parent_task_id)
      if (!parentTask || parentTask.room !== parent_id) throw Object.assign(new Error('所属主任务不存在或不属于当前主项目'), { code: 400 })
    } else {
      parent_task_id = ''
    }
    agent_id = validAssignedAgent(agent_id, Boolean(parent_id))
    owner = String(owner || (agent_id ? PROJECT_AGENTS[agent_id] : '')).trim().slice(0, 80)
    const roomMembers = parent_id ? [...new Set([agent_id, 'yg'])] : (members || ['lead', 'codex', 'doubao', 'gemini', 'antigravity', 'yg'])
    const nextLifecycle = validLifecycle(parent_id ? '已立项' : lifecycle)
    db.prepare(`INSERT INTO rooms
      (id, name, topic, members, created_ts, stage, lifecycle, owner, level, parent_id, parent_task_id, agent_id, goal, due_date)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(rid, nextName, topic ?? null, j(roomMembers), now(), validStage(stage), nextLifecycle, owner,
        String(level || '未分级').trim() || '未分级', parent_id, parent_task_id, agent_id,
        String(goal || '').trim().slice(0, 500), validDate(due_date, '子项目截止日期'))
    addMessage(parentTask
      ? { room: rid, agent: 'hub', kind: 'task_activity', body: `你 在主任务「${parentTask.title}」下创建了子项目「${nextName}」，负责智能体：${PROJECT_AGENTS[agent_id]}；目标：${String(goal || topic || '按项目任务执行')}`, meta: { task_id: parent_task_id, subproject_id: rid } }
      : { room: rid, agent: 'hub', kind: 'system', body: `总项目「${nextName}」已加入项目池，生命周期：${nextLifecycle}；成员：${roomMembers.join(' / ')}` })
  }
  return getRoom(rid)
}

function getRoom(id) {
  const r = db.prepare('SELECT * FROM rooms WHERE id = ?').get(id)
  return r ? { ...r, members: parse(r.members) || [] } : null
}

function renameRoom(id, { name, topic, stage, lifecycle, owner, level, agent_id, goal, due_date }) {
  const current = getRoom(id)
  if (!current) throw Object.assign(new Error('项目不存在'), { code: 404 })
  const nextName = name === undefined ? current.name : String(name).trim()
  if (!nextName) throw Object.assign(new Error('项目名称不能为空'), { code: 400 })
  if (nextName.length > 80) throw Object.assign(new Error('项目名称不能超过 80 个字符'), { code: 400 })
  const nextTopic = topic === undefined ? current.topic : String(topic).trim()
  const nextStage = stage === undefined ? current.stage : validStage(stage)
  const nextLifecycle = current.parent_id
    ? current.lifecycle
    : (lifecycle === undefined ? current.lifecycle : validLifecycle(lifecycle))
  const nextAgent = current.parent_id
    ? validAssignedAgent(agent_id === undefined ? current.agent_id : agent_id, true)
    : ''
  const nextOwner = owner === undefined ? current.owner : String(owner).trim().slice(0, 80)
  const nextLevel = level === undefined ? current.level : String(level).trim().slice(0, 40) || '未分级'
  const nextGoal = goal === undefined ? current.goal : String(goal).trim().slice(0, 500)
  const nextDue = due_date === undefined ? current.due_date : validDate(due_date, '子项目截止日期')
  db.prepare('UPDATE rooms SET name = ?, topic = ?, stage = ?, lifecycle = ?, owner = ?, level = ?, agent_id = ?, goal = ?, due_date = ?, members = ? WHERE id = ?')
    .run(nextName, nextTopic || null, nextStage, nextLifecycle, nextOwner, nextLevel, nextAgent, nextGoal, nextDue,
      j(current.parent_id ? [...new Set([nextAgent, 'yg'])] : current.members), id)
  const updated = getRoom(id)
  broadcast('room', { ...updated, room: id })
  return updated
}

function getBinding(room, agent) {
  return db.prepare('SELECT * FROM agent_sessions WHERE room = ? AND agent = ?').get(room, agent) || null
}

function saveBinding({ room, agent, adapter, sessionId, contextTokens = 0 }) {
  if (!sessionId) throw new Error('sessionId required')
  const old = getBinding(room, agent)
  const same = old?.session_id === sessionId
  const generation = same ? old.generation : (old?.generation || 0) + 1
  const ts = now()
  db.prepare(`INSERT INTO agent_sessions
    (room, agent, adapter, session_id, status, generation, context_tokens, created_ts, last_used_ts)
    VALUES (?,?,?,?, 'active', ?,?,?,?)
    ON CONFLICT(room, agent) DO UPDATE SET
      adapter=excluded.adapter, session_id=excluded.session_id, status='active',
      generation=excluded.generation, context_tokens=excluded.context_tokens, last_used_ts=excluded.last_used_ts`)
    .run(room, agent, adapter, sessionId, generation, Number(contextTokens) || 0, same ? old.created_ts : ts, ts)
  return getBinding(room, agent)
}

function listBindings(room) {
  return db.prepare('SELECT room, agent, adapter, session_id, status, generation, context_tokens, created_ts, last_used_ts FROM agent_sessions WHERE room = ? ORDER BY agent').all(room)
}

const agentQueues = new Map()
function enqueueAgent(key, job) {
  const previous = agentQueues.get(key) || Promise.resolve()
  const current = previous.catch(() => {}).then(job)
  const tail = current.finally(() => { if (agentQueues.get(key) === tail) agentQueues.delete(key) })
  agentQueues.set(key, tail)
  return current
}

/* -------------------------------- messages ------------------------------- */

function addMessage({ room, agent, body, kind = 'say', meta = null }) {
  if (!room) throw Object.assign(new Error('room required'), { code: 400 })
  if (!agent) throw Object.assign(new Error('agent required'), { code: 400 })
  if (body == null) throw Object.assign(new Error('body required'), { code: 400 })
  const ts = now()
  const info = db.prepare('INSERT INTO messages (room, ts, agent, kind, body, meta) VALUES (?,?,?,?,?,?)')
    .run(room, ts, agent, kind, String(body), j(meta))
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(info.lastInsertRowid)
  touch(agent, meta?.tool)
  broadcast('message', row)
  return row
}

function patchMessage(id, body, meta, kind) {
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(id))
  if (!row) throw Object.assign(new Error('no such message'), { code: 404 })
  db.prepare('UPDATE messages SET body = ?, meta = COALESCE(?, meta), kind = COALESCE(?, kind), edited = ? WHERE id = ?')
    .run(String(body), j(meta), kind ?? null, now(), Number(id))
  const next = db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(id))
  broadcast('patch', next)
  return next
}

function listMessages({ room, since = 0, limit = 300 }) {
  return db.prepare('SELECT * FROM messages WHERE room = ? AND id > ? ORDER BY id ASC LIMIT ?')
    .all(room, Number(since) || 0, Math.min(Number(limit) || 300, 2000))
    .map((m) => ({ ...m, meta: parse(m.meta) }))
}

function digest(room, p = policy()) {
  const rows = p.contextWindow > 0
    ? db.prepare('SELECT * FROM messages WHERE room = ? ORDER BY id DESC LIMIT ?').all(room, p.contextWindow).reverse()
    : db.prepare('SELECT * FROM messages WHERE room = ? ORDER BY id ASC').all(room)
  return rows.map((m) => {
    const body = String(m.body).replace(/\s+/g, ' ')
    return `[${new Date(m.ts).toLocaleTimeString('zh-CN', { hour12: false })}] ${m.agent}: ${p.contextChars ? body.slice(0, p.contextChars) : body}`
  }).join('\n')
}

/* -------------------------------- agents --------------------------------- */

function touch(agent, tool) {
  db.prepare(`INSERT INTO agents (name, tool, status, last_seen) VALUES (?,?,?,?)
    ON CONFLICT(name) DO UPDATE SET tool = COALESCE(excluded.tool, agents.tool), status='active', last_seen=excluded.last_seen`)
    .run(agent, tool ?? null, 'active', now())
}

function roster() {
  return db.prepare('SELECT * FROM agents ORDER BY last_seen DESC').all()
}

/* ---------------------------------- SSE ---------------------------------- */

const streams = new Set()
function broadcast(event, row) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(row)}\n\n`
  for (const s of streams) {
    if (s.room && s.room !== row.room) continue
    try { s.res.write(payload) } catch {}
  }
}

if (IS_NEW_DB && listRooms().length === 0) {
  ensureRoom({
    id: 'task-room',
    name: '任务需求室',
    topic: '多 Agent 任务沟通与协作',
    members: ['lead', 'codex', 'doubao', 'yg'],
  })
}

/* -------------------------------- adapters -------------------------------- */

const NODE_BIN = path.dirname(process.execPath)
const firstExisting = (list) => list.find((p) => p && existsSync(p)) || null

/** 在 PATH 里找可执行文件（gemini / 任意第三方 CLI 常见于 npm 全局目录）。 */
function onPath(name) {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const full = path.join(dir, name + ext)
      if (existsSync(full)) return full
    }
  }
  return null
}

function resolveAdapter(to) {
  const env = process.env
  const c = cfg()
  const t = String(to || '').toLowerCase()
  if (t === 'codex' || t === 'codex-main') {
    const p = firstExisting([
      env.HUB_CODEX_CMD || c.codex_cmd || c.codexCmd,
      path.join(env.LOCALAPPDATA || '', 'codex-cli', 'node_modules', '.bin', 'codex.cmd'),
    ]) || onPath('codex')
    if (!p) throw new Error('codex CLI 未找到；设 HUB_CODEX_CMD')
    const sandbox = env.HUB_CODEX_SANDBOX || c.codex_sandbox || 'workspace-write'
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox)) {
      throw new Error('codex_sandbox 只支持 read-only / workspace-write / danger-full-access')
    }
    const resumeSandbox = sandbox === 'danger-full-access'
      ? ['--dangerously-bypass-approvals-and-sandbox']
      : ['-c', `sandbox_mode="${sandbox}"`, '-c', 'approval_policy="never"']
    return {
      agent: 'codex', path: p, nativeSession: true,
      args: (o) => o.sessionId
        ? ['exec', 'resume', o.sessionId, '--json', '--skip-git-repo-check', ...resumeSandbox, '-']
        : ['exec', '--json', '--skip-git-repo-check', '-C', o.cwd, '-s', sandbox, '-'],
    }
  }
  if (t === 'doubao') {
    const p = firstExisting([
      env.HUB_DOUBAO_CMD || c.doubao_cmd || c.doubaoCmd,
      path.join(env.LOCALAPPDATA || '', 'doubao_cli', 'app', 'current', 'doubao.exe'),
    ]) || onPath('doubao')
    if (!p) throw new Error('豆包 CLI 未找到；设 HUB_DOUBAO_CMD')
    return {
      agent: 'doubao', path: p, nativeSession: true,
      args: (o) => ['-C', o.cwd, ...(env.HUB_DOUBAO_MODEL ? ['--model', env.HUB_DOUBAO_MODEL] : []),
        ...(o.sessionId ? ['--resume', o.sessionId] : []),
        '-p', '-', '--permission-mode', env.HUB_DOUBAO_PERMISSION || 'always_allow', '--output-format', 'json'],
    }
  }
  if (t === 'dsh' || t === 'dsh-worker') {
    const p = firstExisting([
      env.HUB_DSH_CMD || c.dsh_cmd || c.dshCmd,
      path.join(env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
    ]) || onPath('dsh')
    if (!p) throw new Error('dsh CLI 未找到；设 HUB_DSH_CMD')
    const patch = path.join(HERE, 'dsh-headless.patch.yml')
    const extra = env.DEEPSEEK_API_KEY
      ? []                                   // 有 API key 就走 api-key 路由
      : ['--patch', patch]                   // 没有就走本机已登录的 deepseek-account
    return {
      agent: 'dsh-worker', path: p, nativeSession: true,
      args: (o) => ['headless', ...extra, '--json', ...(o.sessionId ? ['--session-id', o.sessionId] : []), '-'],
      env: { DSH_PERMISSION_MODE: 'danger-full-access' },
    }
  }
  // Gemini 可走 CLI，也可走独立 Antigravity/Gemini 会话（个人版 Gemini CLI 停用后使用后者）。
  if (t === 'gemini' || t === 'gemini-cli') {
    const driver = env.HUB_GEMINI_DRIVER || c.gemini_driver || 'cli'
    if (driver === 'antigravity') {
      const bridge = env.AGENT_HUD_BRIDGE || c.agent_hud_bridge
      if (!bridge) throw new Error('Gemini 的 Antigravity 驱动需要 Agent HUD Bridge')
      return {
        agent: 'gemini', path: process.execPath, nativeSession: true,
        args: (o) => [path.join(HERE, 'antigravity-adapter.mjs'), o.promptFile, o.room, String(o.ticketId), o.taskId || '', o.sessionId || ''],
        env: {
          AGENT_HUD_BRIDGE: bridge,
          AGENT_HUD_PYTHON: env.AGENT_HUD_PYTHON || c.agent_hud_python || 'python',
          HUB_ASK_TIMEOUT: env.HUB_ASK_TIMEOUT || '600',
        },
      }
    }
    if (driver !== 'cli') throw new Error('gemini_driver 只支持 cli / antigravity')
    const p = firstExisting([
      env.HUB_GEMINI_CMD || c.gemini_cmd || c.geminiCmd,
      path.join(env.APPDATA || '', 'npm', 'gemini.cmd'),
      path.join(env.LOCALAPPDATA || '', 'Programs', 'gemini', 'gemini.exe'),
    ]) || onPath('gemini')
    if (!p) throw new Error('gemini CLI 没装：npm i -g @google/gemini-cli 之后 @gemini 自动可用（房间这边已经接好）')
    const extra = String(env.HUB_GEMINI_ARGS || '').split(/\s+/).filter(Boolean)
    const approvalMode = env.HUB_GEMINI_APPROVAL_MODE || c.gemini_approval_mode || 'default'
    if (!['default', 'auto_edit', 'yolo', 'plan'].includes(approvalMode)) {
      throw new Error('gemini_approval_mode 只支持 default / auto_edit / yolo / plan')
    }
    return {
      agent: 'gemini', path: p, promptPointer: true,
      args: (o) => [...extra, '--approval-mode', approvalMode, '-p', `Read the task file ${o.promptFile} and follow it. Output only the message body for the room.`],
    }
  }
  // Antigravity 没有由 Agent Room 直接启动的统一 headless CLI；通过 Agent HUD 投递，回房间才算完成。
  if (t === 'antigravity') {
    const bridge = env.AGENT_HUD_BRIDGE || c.agent_hud_bridge
    if (!bridge) throw new Error('Antigravity 需要 Agent HUD Bridge：hub config set agent_hud_bridge "<agent_hud_mcp.py 路径>"')
    return {
      agent: 'antigravity', path: process.execPath, nativeSession: true,
      args: (o) => [path.join(HERE, 'antigravity-adapter.mjs'), o.promptFile, o.room, String(o.ticketId), o.taskId || '', o.sessionId || ''],
      env: {
        AGENT_HUD_BRIDGE: bridge,
        AGENT_HUD_PYTHON: env.AGENT_HUD_PYTHON || c.agent_hud_python || 'python',
        HUB_ASK_TIMEOUT: env.HUB_ASK_TIMEOUT || '600',
      },
    }
  }
  // 其它任何 CLI（WorkBuddy / TRAE / Claude / 自研）：用 HUB_CUSTOM_CMD 模板接入。
  if (t === 'custom' || t === 'workbuddy' || t === 'trae' || t === 'claude' || t === 'claude-code') {
    const c = cfg()
    const raw = env.HUB_CUSTOM_CMD || c.customCmd || c.custom_cmd
    if (!raw) {
      throw new Error(`${to} 还没有配可执行命令：hub config set custom_cmd "mytool --file {prompt_file}" 之后 @${to} 就能派活。`
        + ` WorkBuddy 是桌面 agent 没有 CLI，最省事的接法是让它在自己的终端里跑 hub read/say --as workbuddy（见 hub link）。`)
    }
    const [exe, ...rest] = raw.split(/\s+/)
    return { agent: t, path: exe, promptPointer: true, args: (o) => rest.map((a) => a.replace('{prompt_file}', o.promptFile)) }
  }
  throw Object.assign(new Error(`未知目标 ${to}（codex | doubao | dsh | gemini | antigravity | workbuddy | custom）`), { code: 400 })
}

function buildPrompt({ room, to, ask, from, subproject = '', continued = false, handover = false }) {
  const requested = getRoom(room)
  const parent = requested?.parent_id ? getRoom(requested.parent_id) : null
  const r = parent || requested
  const sub = subproject ? getRoom(subproject) : null
  const p = policy()
  const hint = p.replyHint > 0 ? `不超过 ${p.replyHint} 字。` : '长度不限，能给多细就给多细。'
  const groupMembers = [...new Set([...(r?.members || []), ...db.prepare('SELECT agent_id FROM rooms WHERE parent_id = ?').all(r?.id || room).map((x) => x.agent_id)])]
  const project = parent
    ? `子项目任务沟通：${requested.name}（${requested.id}）\n所属主项目：${r?.name || requested.parent_id}（${requested.parent_id}）\n主项目阶段：${r?.stage || '立项'}；负责人：${r?.owner || '待定'}；等级：${r?.level || '未分级'}\n子项目负责智能体：${sub?.agent_id || requested.agent_id}\n子项目目标：${sub?.goal || requested.goal || requested.topic || '按任务看板执行'}`
    : `主项目群聊：${r?.name || room}（${room}）\n主项目阶段：${r?.stage || '立项'}；负责人：${r?.owner || '待定'}；等级：${r?.level || '未分级'}\n项目群成员：${groupMembers.join(' / ')}`
      + (sub ? `\n当前工作所属子项目：${sub.name}（${sub.id}）\n子项目负责智能体：${sub.agent_id}\n子项目目标：${sub.goal || sub.topic || '按任务看板执行'}${sub.due_date ? `\n子项目截止日期：${sub.due_date}` : ''}` : '')
  if (continued) return `# Agent Room 固定会话续接

${project}
你正在续用此项目中 ${to} 的原 CLI 会话，此前上下文已由 CLI 原生保留，不要另开话题或清空此前结论。

## 本次新消息
${from}：${ask}

## 规则
- 只用中文，先给结论，再给要点；${hint}
- 普通对话直接输出要发到项目房间的正文，不要自己再调工具重复发消息。
- 如果本次消息包含交付提交、审计、终审或退回重交要求，必须读取实际交付物并执行对应 CLI/MCP 操作；不要只在聊天里声称完成。
`
  const ctx = handover
    ? '## 上一个会话达到上下文上限后的项目交接记录'
    : (p.contextWindow > 0 ? `## 项目最近对话（最近 ${p.contextWindow} 条）` : '## 项目全部对话（不限条数）')
  const contextPolicy = handover ? { ...p, contextWindow: 50, contextChars: 1200 } : p
  return `# Agent Room「${r?.name || room}」(${room})

${project}
你是这个主项目群聊里的成员：${to}。项目群成员：${groupMembers.join(' / ')}。
${handover ? '原会话已达到上下文上限，这是唯一允许的新会话；请承接以下记录，保持已有结论连续。' : '这是你在本项目的固定会话起点，后续调用会续用本次 CLI 会话。'}

${ctx}
${digest(room, contextPolicy) || '(空)'}

## 你需要回应的一条
${from}：${ask}

## 规则
- 只用中文，先给结论，再给要点；${hint}
- 不要复述本提示词，不要加客套话。
- 普通对话直接输出要发到项目房间的正文，不要自己再调工具重复发消息。
- 如果本次消息包含交付提交、审计、终审或退回重交要求，必须读取实际交付物并执行对应 CLI/MCP 操作；不要只在聊天里声称完成。
`
}

function runAdapter({ adapter, cwd, prompt, promptFile, timeoutMs, sessionId = null, room = '', ticketId = 0, taskId = '' }) {
  return new Promise((resolve) => {
    const started = Date.now()
    const args = adapter.args({ cwd, promptFile, sessionId, room, ticketId, taskId })
    const env = { ...process.env, PATH: `${NODE_BIN};${process.env.PATH || ''}`, HUB_AGENT: adapter.agent, ...(adapter.env || {}) }
    let child
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(adapter.path)) {
      const q = (s) => (/[\s"&|<>^]/.test(s) ? `"${String(s).replace(/"/g, '\\"')}"` : s)
      const line = [adapter.path, ...args].map(q).join(' ')
      child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
        cwd, env, windowsHide: true, windowsVerbatimArguments: true,
      })
    } else {
      child = spawn(adapter.path, args, { cwd, env, windowsHide: true })
    }
    let stdout = '', stderr = ''
    child.stdout.on('data', (d) => { stdout += d; if (stdout.length > 4000000) stdout = stdout.slice(-2000000) })
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 1000000) stderr = stderr.slice(-500000) })
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch {}
      setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 5000)
    }, timeoutMs)
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + err.message, ms: Date.now() - started }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, ms: Date.now() - started }) })
    // promptPointer 的 CLI 从文件里读任务，stdin 只会塞一句空提示；其余走 stdin
    child.stdin.end(adapter.promptPointer ? '' : prompt)
  })
}

function parseAdapterOutput(adapter, out) {
  if (!adapter.nativeSession) return { body: clean(out.stdout), sessionId: null, contextTokens: 0 }
  const docs = []
  for (const line of String(out.stdout || '').replace(/\r/g, '').split('\n')) {
    const s = line.trim()
    if (!s.startsWith('{')) continue
    try { docs.push(JSON.parse(s)) } catch {}
  }
  let sessionId = null
  let contextTokens = 0
  const bodies = []
  for (const doc of docs) {
    sessionId = sessionId || doc.thread_id || doc.sessionId || doc.session_id || null
    const usage = doc.usage || doc.result?.usage
    contextTokens = Number(usage?.input_tokens ?? usage?.inputTokens ?? usage?.total_tokens ?? contextTokens) || contextTokens
    if (adapter.agent === 'codex' && doc.type === 'item.completed' && doc.item?.type === 'agent_message' && doc.item.text) {
      bodies.push(doc.item.text)
    }
    if (adapter.agent === 'dsh-worker' && doc.type === 'final' && doc.text) bodies.push(doc.text)
    if (['antigravity', 'gemini'].includes(adapter.agent) && doc.type === 'antigravity_result' && doc.text) bodies.push(doc.text)
    if (adapter.agent === 'doubao' && doc.type === 'result' && !doc.is_error) {
      const content = doc.result?.content ?? doc.result?.text ?? doc.content
      if (typeof content === 'string' && content.trim()) bodies.push(content)
    }
  }
  return { body: bodies.at(-1)?.trim() || '', sessionId, contextTokens }
}

function isContextLimit(out) {
  const text = `${out.stderr || ''}\n${out.stdout || ''}`
  return /context[ _-]?(length|window|limit)|too many tokens|maximum context|token limit|prompt is too long|conversation too long|exceed.{0,30}context|上下文.{0,12}(上限|超限|过长|长度)/i.test(text)
}

/** 把房间里的活派给真实 CLI，占位消息先落地，回答到了再改写。 */
async function ask({ room, to, text, from = 'yg', cwd, subproject = '', taskId = '', thread = false }) {
  const requestedRoom = getRoom(room)
  if (requestedRoom?.parent_id) {
    subproject = subproject || requestedRoom.id
    if (!thread) room = requestedRoom.parent_id
  }
  const sub = subproject ? getRoom(subproject) : null
  if (subproject && (!sub || (thread ? sub.id !== room : sub.parent_id !== room))) {
    throw Object.assign(new Error(thread ? '子项目任务沟通不属于当前子项目' : '子项目不属于当前主项目群聊'), { code: 400 })
  }
  let adapter
  try {
    adapter = resolveAdapter(to)
  } catch (err) {
    return addMessage({ room, agent: 'hub', kind: 'system', body: `@${to} 暂时接不了活：${err.message}`, meta: { task_id: taskId || undefined } })
  }
  const ticket = addMessage({
    room, agent: adapter.agent, kind: 'thinking',
    body: `正在处理${sub ? `子项目「${sub.name}」中 ` : ''}${from} 的请求…`,
    meta: { adapter: to, tool: to, from, subproject: sub?.id || '', task_id: taskId || undefined, pending: true },
  })
  const ticketId = ticket.id
  const workdir = cwd || path.join(HERE, 'work')
  try { mkdirSync(workdir, { recursive: true }) } catch {}

  enqueueAgent(`${room}:${adapter.agent}`, async () => {
    const binding = adapter.nativeSession ? getBinding(room, adapter.agent) : null
    let resumeId = binding?.status === 'active' ? binding.session_id : null
    let continued = Boolean(resumeId)
    let handover = false

    const execute = async (sessionId, isHandover = false) => {
      const prompt = buildPrompt({
        room, to: adapter.agent, ask: text, from, subproject: sub?.id || '',
        continued: Boolean(sessionId), handover: isHandover,
      })
      const promptFile = path.join(workdir, `${adapter.agent}-${ticketId}-${Date.now()}.prompt.md`)
      try { writeFileSync(promptFile, prompt) } catch {}
      const out = await runAdapter({
        adapter, cwd: workdir, prompt, promptFile, sessionId, room, ticketId, taskId,
        timeoutMs: Number(process.env.HUB_ASK_TIMEOUT || 600) * 1000,
      })
      return { out, parsed: parseAdapterOutput(adapter, out), promptFile }
    }

    let result = await execute(resumeId)
    if (adapter.nativeSession && resumeId && result.out.code !== 0 && isContextLimit(result.out)) {
      db.prepare('UPDATE agent_sessions SET status = ? WHERE room = ? AND agent = ?').run('context_full', room, adapter.agent)
      addMessage({
        room, agent: 'hub', kind: 'system',
        body: `${adapter.agent} 的原会话已达到上下文上限，正在携带项目交接记录续接到新会话。`,
        meta: { task_id: taskId || undefined },
      })
      resumeId = null
      continued = false
      handover = true
      result = await execute(null, true)
    }

    const { out, parsed, promptFile } = result
    const ok = out.code === 0 && parsed.body.length > 0
    const sessionId = parsed.sessionId || (ok ? resumeId : null)
    let saved = null
    if (ok && adapter.nativeSession && sessionId) {
      saved = saveBinding({
        room, agent: adapter.agent, adapter: to, sessionId,
        contextTokens: parsed.contextTokens,
      })
    }
    const meta = {
      adapter: to, tool: to, from, subproject: sub?.id || '', task_id: taskId || undefined, pending: false, exit: out.code, ms: out.ms, prompt: promptFile,
      continued, handover, session_id: saved?.session_id || sessionId || null,
      session_generation: saved?.generation || null,
      session_status: saved?.status || (adapter.nativeSession ? 'unbound' : 'stateless'),
      context_tokens: parsed.contextTokens || 0,
    }

    // agent 自己动手往房间发过消息就别重复贴一遍，但会话绑定仍要保存。
    const selfPosted = db.prepare('SELECT id FROM messages WHERE room = ? AND id > ? AND agent = ? LIMIT 1')
      .get(room, ticketId, adapter.agent)
    if (selfPosted) {
      patchMessage(ticketId, '（该 agent 已直接在房间作答）', { ...meta, pending: false }, 'system')
    } else {
      patchMessage(ticketId, ok ? (sub ? `[子项目：${sub.name}]\n${parsed.body}` : parsed.body) : explain(adapter.agent, out), meta, ok ? 'say' : 'system')
    }
    if (ok && adapter.nativeSession && !saved) {
      addMessage({
        room, agent: 'hub', kind: 'system',
        body: `${adapter.agent} 已回答，但 CLI 未返回会话 ID；本次不能承诺下一轮原会话续接。`,
        meta: { task_id: taskId || undefined },
      })
    }
  }).catch((err) => {
    patchMessage(ticketId, `（派发给 ${adapter.agent} 失败：${err.message}）`, { adapter: to, task_id: taskId || undefined, pending: false }, 'system')
  })
  return ticket
}

function explain(agent, out) {
  const err = `${out.stderr || ''}\n${out.stdout || ''}`
  if (/ACCOUNT_SIGN_IN_REQUIRED|MISSING_CREDENTIAL|NO_ADAPTER/i.test(err)) {
    return `DSH 分身暂时起不来：这台机器上的 headless 没有可用的模型凭证（桌面端登录态不给 headless 用）。\n配一个 DEEPSEEK_API_KEY 之后 @dsh 自动可用；在那之前 @lead 由我在会话里人工回。`
  }
  if (/permission.*preset/i.test(err)) {
    return `DSH 分身的 permission preset 没配好（sandbox 与 approval 默认值对不上），见 agent-hub/dsh-headless.patch.yml。`
  }
  return `（${agent} 没有返回内容，exit=${out.code}）\n${err.trim().split('\n').slice(-4).join('\n')}`
}

function clean(raw) {
  let s = String(raw || '').replace(/\r/g, '').trim()
  // Codex exec 会在最前面打 model/session 之类的日志行，取最后一个 "codex" 之后的正文
  const lines = s.split('\n')
  const marker = lines.findIndex((l) => /^\[?\d{4}-\d\d-\d\dT|^codex$|^mcp startup/i.test(l))
  if (marker === 0) s = lines.slice(1).join('\n').trim()
  s = s.replace(/^.*?session id:.*$/gim, '').trim()
  const cut = s.split('\n').filter((l) => !/^(thinking|tokens used|--------)/i.test(l.trim())).join('\n')
  const out = cut || s
  const max = policy().replyMax
  return max > 0 ? out.slice(0, max) : out
}

/* --------------------------------- HTTP ---------------------------------- */

const uiPath = path.join(HERE, 'ui.html')
const projectsPath = path.join(HERE, 'projects.html')
const json = (res, code, value) => {
  const body = JSON.stringify(value, null, 2)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  if (!chunks.length) return {}
  const raw = Buffer.concat(chunks).toString('utf8')
  try { return JSON.parse(raw) } catch { throw Object.assign(new Error('invalid JSON'), { code: 400 }) }
}

const startedAt = Date.now()

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || HOST}`)
  const p = url.pathname
  try {
    if (p === '/health') {
      return json(res, 200, {
        ok: true, pid: process.pid, port: PORT, db: DB_PATH, room: 'agent-room',
        uptime_sec: Math.round((Date.now() - startedAt) / 1000),
        counts: { rooms: db.prepare('SELECT COUNT(*) c FROM rooms').get().c, messages: db.prepare('SELECT COUNT(*) c FROM messages').get().c },
        policy: policy(),
      })
    }

    const given = req.headers['x-hub-token'] || url.searchParams.get('token')
    if (given !== TOKEN) return json(res, 401, { error: 'bad or missing hub token' })

    if (p === '/' || p === '/index.html' || p === '/projects' || p === '/projects.html') {
      const html = readFileSync(p === '/' || p === '/index.html' ? uiPath : projectsPath)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': html.length })
      return res.end(html)
    }

    if (p === '/api/stream' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' })
      res.write('retry: 1500\n\n')
      const entry = { res, room: url.searchParams.get('room') || null }
      streams.add(entry)
      const since = Number(url.searchParams.get('since') || 0)
      if (entry.room) for (const m of listMessages({ room: entry.room, since, limit: 300 })) res.write(`event: message\ndata: ${JSON.stringify(m)}\n\n`)
      const ping = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 15000)
      req.on('close', () => { clearInterval(ping); streams.delete(entry) })
      return
    }

    if (p === '/api/rooms' && req.method === 'GET') return json(res, 200, { rooms: listRooms() })
    if (p === '/api/rooms' && req.method === 'POST') {
      const b = await readBody(req)
      const room = ensureRoom(b)
      broadcast('room', { ...room, room: room.id })
      return json(res, 201, { room })
    }
    const dr = p.match(/^\/api\/rooms\/([^/]+)$/)
    if (dr && req.method === 'PATCH') {
      const id = decodeURIComponent(dr[1])
      const b = await readBody(req)
      return json(res, 200, { room: renameRoom(id, b) })
    }
    if (dr && req.method === 'DELETE') {
      const id = decodeURIComponent(dr[1])
      const ids = [id, ...db.prepare('SELECT id FROM rooms WHERE parent_id = ?').all(id).map((r) => r.id)]
      db.exec('BEGIN')
      try {
        for (const roomId of ids) {
          db.prepare('DELETE FROM messages WHERE room = ?').run(roomId)
          db.prepare('DELETE FROM cursors WHERE room = ?').run(roomId)
          db.prepare('DELETE FROM agent_sessions WHERE room = ?').run(roomId)
          db.prepare('DELETE FROM project_stages WHERE room = ?').run(roomId)
          db.prepare('DELETE FROM task_reviews WHERE task_id IN (SELECT id FROM project_tasks WHERE room = ?)').run(roomId)
          db.prepare('DELETE FROM task_artifacts WHERE task_id IN (SELECT id FROM project_tasks WHERE room = ?)').run(roomId)
          db.prepare('DELETE FROM task_submissions WHERE task_id IN (SELECT id FROM project_tasks WHERE room = ?)').run(roomId)
          db.prepare('DELETE FROM project_tasks WHERE room = ?').run(roomId)
          db.prepare('DELETE FROM rooms WHERE id = ?').run(roomId)
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return json(res, 200, { deleted: id, deleted_rooms: ids })
    }

    if (p === '/api/stages' && req.method === 'GET') {
      const room = url.searchParams.get('room')
      if (!room) return json(res, 400, { error: 'room required' })
      return json(res, 200, { stages: listProjectStages(room), available_modules: STAGE_MODULES })
    }
    if (p === '/api/stages' && req.method === 'PATCH') {
      const b = await readBody(req)
      if (!b.room || !b.stage) return json(res, 400, { error: 'room and stage required' })
      return json(res, 200, { stage: updateProjectStage(b) })
    }

    if (p === '/api/tasks' && req.method === 'GET') {
      const room = url.searchParams.get('room')
      if (!room) return json(res, 400, { error: 'room required' })
      return json(res, 200, { tasks: listTasks(room) })
    }
    if (p === '/api/tasks' && req.method === 'POST') {
      const b = await readBody(req)
      if (!b.room || !b.title) return json(res, 400, { error: 'room and title required' })
      return json(res, 201, { task: createTask(b) })
    }
    const commentMatch = p.match(/^\/api\/tasks\/([^/]+)\/comments$/)
    if (commentMatch && req.method === 'GET') {
      const id = decodeURIComponent(commentMatch[1])
      return json(res, 200, { comments: listTaskComments(id) })
    }
    if (commentMatch && req.method === 'POST') {
      const id = decodeURIComponent(commentMatch[1])
      const b = await readBody(req)
      return json(res, 202, await addTaskComment(id, b))
    }
    const deliveryMatch = p.match(/^\/api\/tasks\/([^/]+)\/delivery$/)
    if (deliveryMatch && req.method === 'GET') return json(res, 200, deliveryView(decodeURIComponent(deliveryMatch[1])))
    const submitMatch = p.match(/^\/api\/tasks\/([^/]+)\/submit$/)
    if (submitMatch && req.method === 'POST') {
      const b = await readBody(req)
      return json(res, 201, await submitDelivery(decodeURIComponent(submitMatch[1]), b))
    }
    const reviewMatch = p.match(/^\/api\/submissions\/([^/]+)\/(review|approve)$/)
    if (reviewMatch && req.method === 'POST') {
      const b = await readBody(req)
      const fn = reviewMatch[2] === 'review' ? reviewDelivery : approveDelivery
      return json(res, 200, await fn(decodeURIComponent(reviewMatch[1]), b))
    }
    const artifactMatch = p.match(/^\/api\/artifacts\/([^/]+)\/download$/)
    if (artifactMatch && req.method === 'GET') {
      const artifact = artifactById(decodeURIComponent(artifactMatch[1]))
      const size = statSync(artifact.path).size
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': size,
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(artifact.name)}`,
        'x-content-sha256': artifact.sha256,
      })
      const stream = createReadStream(artifact.path)
      stream.on('error', () => { try { res.destroy() } catch {} })
      stream.pipe(res)
      return
    }
    const taskMatch = p.match(/^\/api\/tasks\/([^/]+)$/)
    if (taskMatch && req.method === 'PATCH') {
      const b = await readBody(req)
      return json(res, 200, { task: updateTask(decodeURIComponent(taskMatch[1]), b) })
    }
    if (taskMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(taskMatch[1])
      const children = db.prepare('SELECT COUNT(*) c FROM rooms WHERE parent_task_id = ?').get(id).c
      if (children) return json(res, 400, { error: '这条主任务下仍有子项目，请先处理子项目后再删除任务' })
      const result = db.prepare('DELETE FROM project_tasks WHERE id = ?').run(id)
      if (!result.changes) return json(res, 404, { error: '任务不存在' })
      db.prepare('DELETE FROM task_reviews WHERE task_id = ?').run(id)
      db.prepare('DELETE FROM task_artifacts WHERE task_id = ?').run(id)
      db.prepare('DELETE FROM task_submissions WHERE task_id = ?').run(id)
      return json(res, 200, { deleted: id })
    }

    if (p === '/api/sessions' && req.method === 'GET') {
      const room = url.searchParams.get('room')
      if (!room) return json(res, 400, { error: 'room required' })
      return json(res, 200, { sessions: listBindings(room) })
    }

    if (p === '/api/messages' && req.method === 'GET') {
      const q = url.searchParams
      const room = q.get('room')
      if (!room) return json(res, 400, { error: 'room required' })
      return json(res, 200, { messages: listMessages({ room, since: q.get('since'), limit: q.get('limit') }) })
    }
    if (p === '/api/messages' && req.method === 'POST') {
      const b = await readBody(req)
      return json(res, 201, { message: addMessage(b) })
    }

    const pm = p.match(/^\/api\/messages\/(\d+)$/)
    if (pm && (req.method === 'PATCH' || req.method === 'POST')) {
      const b = await readBody(req)
      return json(res, 200, { message: patchMessage(pm[1], b.body, b.meta) })
    }

    if (p === '/api/ask' && req.method === 'POST') {
      const b = await readBody(req)
      if (!b.room || !b.text) return json(res, 400, { error: 'room and text required' })
      const ticket = await ask({ room: b.room, to: b.to || 'codex', text: b.text, from: b.from || 'yg', cwd: b.cwd, subproject: b.subproject || '', taskId: b.taskId || '', thread: Boolean(b.thread) })
      return json(res, 202, { ticket })
    }

    if (p === '/api/presence' && req.method === 'POST') {
      const b = await readBody(req)
      touch(b.agent, b.tool)
      return json(res, 200, { ok: true, agents: roster() })
    }
    if (p === '/api/roster' && req.method === 'GET') return json(res, 200, { agents: roster() })

    if (p === '/api/cursor' && req.method === 'POST') {
      const b = await readBody(req)
      db.prepare('INSERT INTO cursors (room, agent, last_id) VALUES (?,?,?) ON CONFLICT(room, agent) DO UPDATE SET last_id=excluded.last_id')
        .run(b.room, b.agent, Number(b.last_id) || 0)
      return json(res, 200, { ok: true })
    }
    if (p === '/api/cursor' && req.method === 'GET') {
      const row = db.prepare('SELECT last_id FROM cursors WHERE room = ? AND agent = ?').get(url.searchParams.get('room'), url.searchParams.get('agent'))
      return json(res, 200, { last_id: row?.last_id ?? 0 })
    }

    return json(res, 404, { error: 'not found', path: p })
  } catch (err) {
    return json(res, err.code && Number.isInteger(err.code) ? err.code : 500, { error: String(err.message || err) })
  }
})

server.listen(PORT, HOST, () => {
  console.log(JSON.stringify({ event: 'listening', url: `http://${HOST}:${PORT}`, db: DB_PATH, pid: process.pid }))
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { try { server.close() } catch {}; try { db.close() } catch {}; process.exit(0) })
}
