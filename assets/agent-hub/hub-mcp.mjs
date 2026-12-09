#!/usr/bin/env node
// Agent Room MCP server（stdio，零依赖）—— 让 Codex / 任何 MCP 客户端直接有房间工具。
// 注册：
//   [mcp_servers.agent_room]
//   command = '<node.exe>'
//   args = ['<...>\\agent-hub\\hub-mcp.mjs']
//   [mcp_servers.agent_room.env]
//   HUB_AGENT = "codex"
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const HOME = process.env.HUB_HOME || path.join(homedir(), '.agent-hub')
const BASE = process.env.HUB_URL || `http://127.0.0.1:${process.env.HUB_PORT || 8793}`
const AGENT = process.env.HUB_AGENT || 'codex'
const TOKEN = process.env.HUB_TOKEN || (existsSync(path.join(HOME, 'token')) ? readFileSync(path.join(HOME, 'token'), 'utf8').trim() : '')
const DEFAULT_ROOM = process.env.HUB_ROOM || 'task-room'

async function api(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json', 'x-hub-token': TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  })
  const raw = await res.text()
  let data = {}
  try { data = raw ? JSON.parse(raw) : {} } catch { data = { raw } }
  if (!res.ok) throw new Error(data.error || `${res.status}`)
  return data
}

const fmt = (m) => `[${new Date(m.ts).toLocaleTimeString('zh-CN', { hour12: false })}] ${m.agent}: ${m.body}`

const tools = [
  {
    name: 'room_list',
    description: '列出本机 Agent Room 里的所有聊天室（房间 id、名称、成员、消息数）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'room_read',
    description: `读取 Agent Room 聊天室的最近消息（默认房间 ${DEFAULT_ROOM}）。开会话第一件事就是读房间，知道自己接手前的上下文。`,
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: '房间 id，默认 task-room' },
        since: { type: 'number', description: '只取 id 大于它的消息，默认 0（最近 30 条）' },
        limit: { type: 'number', description: '最多取多少条，默认 30' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'room_say',
    description: '往 Agent Room 聊天室发一条消息；房间里 DSH、Codex、豆包、人都会读到。用于汇报结论、提问、交接。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '消息正文（中文，先结论后要点）' },
        room: { type: 'string', description: `房间 id，默认 ${DEFAULT_ROOM}` },
        agent: { type: 'string', description: `发言身份，默认 ${AGENT}` },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'room_ask',
    description: '把任务派给 codex / doubao / dsh / gemini / antigravity / workbuddy / custom 真实执行，回答会自动回到房间。',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '派给谁：codex | doubao | dsh | gemini | antigravity | workbuddy | custom' },
        text: { type: 'string', description: '要它做什么' },
        room: { type: 'string', description: `房间 id，默认 ${DEFAULT_ROOM}` },
      },
      required: ['to', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_get',
    description: '读取任务交付门禁、全部提交版本、沟通时间线、审计/终审结论和交付物路径。审批前必须先读。',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'], additionalProperties: false },
  },
  {
    name: 'task_submit',
    description: `以固定身份 ${AGENT} 提交任务交付；只有指定执行人可用。必须提供真实文件路径，提交后自动通知 Codex 审计。`,
    inputSchema: {
      type: 'object', properties: {
        task_id: { type: 'string' }, summary: { type: 'string' }, test_report: { type: 'string' },
        artifacts: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string' } }, required: ['path'] } },
      }, required: ['task_id', 'summary', 'artifacts'], additionalProperties: false,
    },
  },
  {
    name: 'task_review',
    description: `以固定身份 ${AGENT} 审计提交版本；只有指定审计人可用。pass 进入 Gemini 终审，reject 退回执行人。`,
    inputSchema: { type: 'object', properties: { submission_id: { type: 'string' }, verdict: { type: 'string', enum: ['pass', 'reject'] }, text: { type: 'string' } }, required: ['submission_id', 'verdict', 'text'], additionalProperties: false },
  },
  {
    name: 'task_approve',
    description: `以固定身份 ${AGENT} 终审提交版本；只有上级负责人可用。Codex 审计 pass 后才允许判定交付。`,
    inputSchema: { type: 'object', properties: { submission_id: { type: 'string' }, verdict: { type: 'string', enum: ['pass', 'reject'] }, text: { type: 'string' } }, required: ['submission_id', 'verdict', 'text'], additionalProperties: false },
  },
]

async function callTool(name, args = {}) {
  const room = args.room || DEFAULT_ROOM
  if (name === 'room_list') {
    const { rooms } = await api('GET', '/api/rooms')
    if (!rooms.length) return '还没有房间。用 hub new task-room 建一个。'
    return rooms.map((r) => `#${r.id} ${r.name} · ${r.messages} 条 · 成员 ${r.members.join('/')}`).join('\n')
  }
  if (name === 'room_read') {
    const { messages } = await api('GET', `/api/messages?room=${encodeURIComponent(room)}&since=${args.since || 0}&limit=${args.limit || 30}`)
    if (!messages.length) return `#${room} 没有新消息`
    return `#${room} 最近消息：\n` + messages.map(fmt).join('\n')
  }
  if (name === 'room_say') {
    const { message } = await api('POST', '/api/messages', { room, agent: AGENT, body: args.text })
    return `已发送到 #${room}（#${message.id}）`
  }
  if (name === 'room_ask') {
    const { ticket } = await api('POST', '/api/ask', { room, to: args.to, text: args.text, from: AGENT })
    return `已派给 ${args.to}（占位消息 #${ticket.id}），回答会出现在 #${room} 里。`
  }
  if (name === 'task_get') {
    const [delivery, timeline] = await Promise.all([
      api('GET', `/api/tasks/${encodeURIComponent(args.task_id)}/delivery`),
      api('GET', `/api/tasks/${encodeURIComponent(args.task_id)}/comments`),
    ])
    return JSON.stringify({ ...delivery, timeline: timeline.comments }, null, 2)
  }
  if (name === 'task_submit') {
    const result = await api('POST', `/api/tasks/${encodeURIComponent(args.task_id)}/submit`, { from: AGENT, summary: args.summary, test_report: args.test_report || '', artifacts: args.artifacts })
    return JSON.stringify({ ok: true, task_id: result.task.id, delivery_status: result.task.delivery_status, current: result.current }, null, 2)
  }
  if (name === 'task_review' || name === 'task_approve') {
    const action = name === 'task_review' ? 'review' : 'approve'
    const result = await api('POST', `/api/submissions/${encodeURIComponent(args.submission_id)}/${action}`, { from: AGENT, verdict: args.verdict, body: args.text })
    return JSON.stringify({ ok: true, task_id: result.task.id, task_status: result.task.status, delivery_status: result.task.delivery_status, current: result.current }, null, 2)
  }
  throw new Error('unknown tool: ' + name)
}

/* ------------------------------ JSON-RPC stdio ----------------------------- */

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')

async function handle(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'agent-room', version: '1.1.0' },
      },
    })
  }
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools } })
  if (method === 'tools/call') {
    try {
      const out = await callTool(params?.name, params?.arguments || {})
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(out) }] } })
    } catch (err) {
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '出错：' + err.message }], isError: true } })
    }
  }
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} })
  if (id !== undefined) return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
}

let buf = ''
const inflight = new Set()
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    const p = handle(msg).catch(() => {})
    inflight.add(p)
    p.finally(() => inflight.delete(p))
  }
})
process.stdin.on('end', async () => {
  // 等所有在途调用把结果写出去再退出，否则最后一条会丢
  await Promise.allSettled([...inflight])
  await new Promise((r) => setTimeout(r, 30))
  process.exit(0)
})
