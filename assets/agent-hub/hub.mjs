#!/usr/bin/env node
// Agent Room CLI —— 任何能跑 shell 的 CLI 都能进房间。
//   hub status | start | stop
//   hub rooms
//   hub new <id> --name "..." --topic "..." --members lead,codex,doubao,yg
//   hub rename <room> <新名称>
//   hub stage <room> <立项|需求|开发|测试|交付|跟进>
//   hub sessions <room>
//   hub rm <room>
//   hub say <room> "内容" [--as lead] [--kind say]
//   hub read <room> [--as lead] [--since N] [--limit N] [--all] [--json]
//   hub watch <room> [--as lead]          # SSE 实时跟随
//   hub ask <room> --to codex --text "..." # 把活真的派给 codex/豆包/dsh
//   hub link                              # 打印接入片段
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOME = process.env.HUB_HOME || path.join(homedir(), '.agent-hub')
const BASE = process.env.HUB_URL || `http://127.0.0.1:${process.env.HUB_PORT || 8793}`
const TOKEN_FILE = path.join(HOME, 'token')
const NODE = process.execPath

const argv = process.argv.slice(2)
const cmd = argv[0]
const rest = argv.slice(1)
const flag = (name, dflt) => {
  const i = rest.indexOf(`--${name}`)
  if (i >= 0) {
    const v = rest[i + 1]
    return v && !v.startsWith('--') ? v : true
  }
  const eq = rest.find((a) => a.startsWith(`--${name}=`))
  return eq ? eq.slice(name.length + 3) : dflt
}
const has = (name) => rest.includes(`--${name}`) || rest.some((a) => a.startsWith(`--${name}=`))
const positional = () => rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--') && !rest[i - 1].includes('=')))
const text = (from = 1) => positional().slice(from).join(' ')

const token = () => (existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, 'utf8').trim() : '')

async function api(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json', 'x-hub-token': token() },
    body: body ? JSON.stringify(body) : undefined,
  })
  const raw = await res.text()
  let data = {}
  try { data = raw ? JSON.parse(raw) : {} } catch { data = { raw } }
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`)
  return data
}

async function healthy() {
  try {
    const res = await fetch(BASE + '/health', { signal: AbortSignal.timeout(1200) })
    const data = await res.json()
    return data?.ok ? data : null
  } catch { return null }
}

async function ensureUp() {
  if (await healthy()) return true
  const child = spawn(NODE, [path.join(HERE, 'hub-daemon.mjs')], {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, HUB_HOME: HOME },
  })
  child.unref()
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250))
    if (await healthy()) return true
  }
  throw new Error(`房间守护进程没起来；手动跑 node hub-daemon.mjs 看报错`)
}

const whoami = () => String(flag('as', process.env.HUB_AGENT || 'lead'))
const roomArg = () => positional()[0]

/** 房间参数既认 id，也认中文名（hub read 任务需求室 也能用）。 */
async function resolveRoom(arg) {
  if (!arg) return arg
  const { rooms } = await api('GET', '/api/rooms')
  if (rooms.some((r) => r.id === arg)) return arg
  const byName = rooms.find((r) => r.name === arg)
  return byName ? byName.id : arg
}

async function main() {
  if (!cmd || cmd === 'help' || has('help')) {
    console.log(`Agent Room CLI

  hub status
  hub start | stop
  hub rooms
  hub new <room> --name "任务室" --topic "..." --members lead,codex,doubao,yg
  hub rename <room> <新名称>
  hub stage <room> <立项|需求|开发|测试|交付|跟进>
  hub sessions <room>
  hub rm <room>
  hub say <room> "内容" [--as lead] [--kind say]
  hub read <room> [--as lead] [--all|--since N] [--json]
  hub watch <room> [--as lead]
  hub ask <room> --to codex|doubao|gemini|antigravity|workbuddy|dsh|custom --text "要它做什么"
  hub delivery <task-id> [--json]
  hub submit <task-id> --as antigravity --text "交付说明" --test "验证结果" --artifact "C:\\path\\file.md"
  hub review <submission-id> --as codex --verdict pass|reject --text "审计结论"
  hub approve <submission-id> --as gemini --verdict pass|reject --text "终审结论"
  hub download <artifact-id> <保存路径>
  hub config [set custom_cmd "mytool --file {prompt_file}"]
  hub link

环境变量：HUB_URL / HUB_PORT / HUB_HOME / HUB_AGENT
房间参数可以写 id（task-room），也可以写显示名（任务需求室）。
`)
    return
  }

  if (cmd === 'status') {
    const h = await healthy()
    if (!h) return console.log(`房间服务未运行（${BASE}）。用 hub start 拉起。`)
    return console.log(`运行中  ${BASE}  pid=${h.pid}  房间=${h.counts.rooms}  消息=${h.counts.messages}  db=${h.db}`)
  }
  if (cmd === 'start') { await ensureUp(); const h = await healthy(); return console.log(`已启动 ${BASE} pid=${h.pid}`) }
  if (cmd === 'stop') {
    const h = await healthy()
    if (!h) return console.log('本来就没运行')
    try { process.kill(h.pid) } catch (e) { console.log('kill 失败：' + e.message) }
    return console.log(`已停止 pid=${h.pid}`)
  }

  await ensureUp()

  if (cmd === 'rooms') {
    const { rooms } = await api('GET', '/api/rooms')
    if (has('json')) return console.log(JSON.stringify(rooms, null, 2))
    for (const r of rooms) {
      console.log(`${r.id}\t${r.name}\t${r.stage || '立项'}\t${r.owner || '负责人待定'}\t${r.level || '未分级'}\t${r.messages} 条`)
    }
    return
  }

  if (cmd === 'new') {
    const id = roomArg()
    const { room } = await api('POST', '/api/rooms', {
      id,
      name: flag('name', id),
      topic: flag('topic', ''),
      members: String(flag('members', 'lead,codex,doubao,yg')).split(',').map((s) => s.trim()),
      stage: flag('stage', '立项'),
      owner: flag('owner', ''),
      level: flag('level', '未分级'),
    })
    return console.log(`房间已就绪：#${room.id}  ${room.name}  成员 ${room.members.join(' / ')}`)
  }

  if (cmd === 'rename') {
    const room = await resolveRoom(roomArg())
    const name = text(1).trim()
    if (!room || !name) throw new Error('用法：hub rename <room> <新名称>')
    const { room: updated } = await api('PATCH', '/api/rooms/' + encodeURIComponent(room), { name })
    return console.log(`项目已改名：#${updated.id}  ${updated.name}`)
  }

  if (cmd === 'stage') {
    const room = await resolveRoom(roomArg())
    const stage = text(1).trim()
    if (!room || !stage) throw new Error('用法：hub stage <room> <立项|需求|开发|测试|交付|跟进>')
    const { room: updated } = await api('PATCH', '/api/rooms/' + encodeURIComponent(room), { stage })
    return console.log(`项目阶段：#${updated.id}  ${updated.name} → ${updated.stage}`)
  }

  if (cmd === 'sessions') {
    const room = await resolveRoom(roomArg())
    if (!room) throw new Error('用法：hub sessions <room>')
    const { sessions } = await api('GET', '/api/sessions?room=' + encodeURIComponent(room))
    if (has('json')) return console.log(JSON.stringify(sessions, null, 2))
    if (!sessions.length) return console.log('还没有建立固定会话')
    for (const s of sessions) console.log(`${s.agent}\t${s.status}\t第 ${s.generation} 代\t${s.session_id}\t${s.context_tokens || 0} tokens`)
    return
  }

  if (cmd === 'rm') {
    const room = await resolveRoom(roomArg())
    if (!room) throw new Error('用法：hub rm <room>')
    const r = await api('DELETE', '/api/rooms/' + encodeURIComponent(room))
    return console.log('已删除房间 #' + r.deleted)
  }

  if (cmd === 'say') {
    const room = await resolveRoom(roomArg())
    const body = text(1)
    if (!room || !body) throw new Error('用法：hub say <room> "内容" [--as lead]')
    const { message } = await api('POST', '/api/messages', { room, agent: whoami(), body, kind: flag('kind', 'say'), meta: { task_id: flag('task-id', undefined), subproject_id: flag('subproject', undefined) } })
    return console.log(`#${message.id} ${message.agent}: ${String(message.body).slice(0, 120)}`)
  }

  if (cmd === 'read') {
    const room = await resolveRoom(roomArg())
    if (!room) throw new Error('用法：hub read <room> [--as lead]')
    const agent = whoami()
    let since = Number(flag('since', 0)) || 0
    if (!since && !has('all') && !has('since')) {
      const c = await api('GET', `/api/cursor?room=${encodeURIComponent(room)}&agent=${encodeURIComponent(agent)}`)
      since = c.last_id || 0
    }
    const { messages } = await api('GET', `/api/messages?room=${encodeURIComponent(room)}&since=${since}&limit=${Number(flag('limit', 200))}`)
    if (has('json')) return console.log(JSON.stringify(messages, null, 2))
    for (const m of messages) {
      const t = new Date(m.ts).toLocaleTimeString('zh-CN', { hour12: false })
      console.log(`[${t}] ${m.agent}: ${m.body}`)
    }
    if (!messages.length) console.log('(没有新消息)')
    const last = messages.at(-1)
    if (last) await api('POST', '/api/cursor', { room, agent, last_id: last.id })
    return
  }

  if (cmd === 'watch') {
    const room = await resolveRoom(roomArg())
    if (!room) throw new Error('用法：hub watch <room> [--as lead]')
    const agent = whoami()
    const c = await api('GET', `/api/cursor?room=${encodeURIComponent(room)}&agent=${encodeURIComponent(agent)}`)
    const url = `${BASE}/api/stream?room=${encodeURIComponent(room)}&since=${c.last_id || 0}&token=${token()}`
    console.log(`跟随 #${room}（Ctrl+C 退出）`)
    const res = await fetch(url)
    const dec = new TextDecoder()
    let buf = ''
    let lastId = c.last_id || 0
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx); buf = buf.slice(idx + 2)
        const line = block.split('\n').find((l) => l.startsWith('data:'))
        if (!line) continue
        const m = JSON.parse(line.slice(5).trim())
        const t = new Date(m.ts).toLocaleTimeString('zh-CN', { hour12: false })
        console.log(`[${t}] ${m.agent}: ${m.body}`)
        if (m.id > lastId) { lastId = m.id; await api('POST', '/api/cursor', { room, agent, last_id: lastId }).catch(() => {}) }
      }
    }
    return
  }

  if (cmd === 'ask') {
    const room = await resolveRoom(roomArg())
    const to = String(flag('to', 'codex'))
    const body = String(flag('text', '') || text(1))
    if (!room || !body) throw new Error('用法：hub ask <room> --to codex --text "..."')
    const { ticket } = await api('POST', '/api/ask', { room, to, text: body, from: whoami(), cwd: flag('cwd', undefined), taskId: flag('task-id', ''), thread: has('thread') })
    if (ticket.kind === 'system') return console.log(ticket.body)
    return console.log(`已派发给 ${to}（占位消息 #${ticket.id}，回答到了会自动改写）`)
  }

  if (cmd === 'delivery') {
    const id = roomArg()
    if (!id) throw new Error('用法：hub delivery <task-id>')
    const result = await api('GET', `/api/tasks/${encodeURIComponent(id)}/delivery`)
    if (has('json')) return console.log(JSON.stringify(result, null, 2))
    console.log(`任务：${result.task.title}\n状态：${result.task.status} / ${result.task.delivery_status}\n执行：${result.gate.executor} / 审计：${result.gate.auditor} / 终审：${result.gate.approver}`)
    for (const s of result.submissions) {
      console.log(`\nv${s.version} ${s.id} [${s.status}] ${s.summary}`)
      for (const a of s.artifacts) console.log(`  文件 ${a.id} ${a.name} ${a.path} sha256=${a.sha256}`)
      for (const r of s.reviews) console.log(`  ${r.role} ${r.reviewer} ${r.verdict}: ${r.body}`)
    }
    return
  }

  if (cmd === 'submit') {
    const id = roomArg()
    const summary = String(flag('text', ''))
    if (!id || !summary) throw new Error('用法：hub submit <task-id> --as <执行人> --text "交付说明" --artifact "文件路径"')
    let artifacts = []
    const manifest = flag('artifacts', '')
    if (manifest) {
      const raw = existsSync(String(manifest)) ? readFileSync(String(manifest), 'utf8') : String(manifest)
      artifacts = JSON.parse(raw)
    } else if (flag('artifact', '')) artifacts = [{ path: String(flag('artifact', '')) }]
    const result = await api('POST', `/api/tasks/${encodeURIComponent(id)}/submit`, { from: whoami(), summary, test_report: String(flag('test', '')), artifacts })
    return console.log(JSON.stringify({ ok: true, task_id: result.task.id, delivery_status: result.task.delivery_status, submission: result.current }, null, 2))
  }

  if (cmd === 'review' || cmd === 'approve') {
    const id = roomArg()
    const verdict = String(flag('verdict', ''))
    const body = String(flag('text', ''))
    if (!id || !verdict || !body) throw new Error(`用法：hub ${cmd} <submission-id> --as <审批人> --verdict pass|reject --text "结论"`)
    const result = await api('POST', `/api/submissions/${encodeURIComponent(id)}/${cmd}`, { from: whoami(), verdict, body })
    return console.log(JSON.stringify({ ok: true, task_id: result.task.id, task_status: result.task.status, delivery_status: result.task.delivery_status, submission: result.current }, null, 2))
  }

  if (cmd === 'download') {
    const id = roomArg()
    const destination = positional()[1]
    if (!id || !destination) throw new Error('用法：hub download <artifact-id> <保存路径>')
    const res = await fetch(`${BASE}/api/artifacts/${encodeURIComponent(id)}/download`, { headers: { 'x-hub-token': token() } })
    if (!res.ok) {
      let message = `${res.status} ${res.statusText}`
      try { message = (await res.json()).error || message } catch {}
      throw new Error(message)
    }
    writeFileSync(destination, Buffer.from(await res.arrayBuffer()))
    return console.log(`已下载：${destination}`)
  }

  if (cmd === 'config') {
    const file = path.join(HOME, 'config.json')
    const cur = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
    const pos = positional()
    if (pos[0] === 'set') {
      const key = pos[1]
      const value = pos.slice(2).join(' ')
      if (!key || !value) throw new Error('用法：hub config set custom_cmd "mytool --file {prompt_file}" | hub config set context off')
      // 一把梭：context off = 关掉房间侧所有上下文/长度限制；context default = 恢复默认
      if (key === 'context') {
        const keys = ['context_window', 'context_char_limit', 'reply_hint', 'reply_max']
        if (/^(off|full|unlimited|none|all)$/i.test(value)) for (const k of keys) cur[k] = 'off'
        else if (/^default$/i.test(value)) for (const k of keys) delete cur[k]
        else if (/^\d+$/.test(value)) cur.context_window = Number(value)
        else throw new Error('用法：hub config set context off | default | <条数>')
      } else {
        cur[key] = value
      }
      writeFileSync(file, JSON.stringify(cur, null, 2))
      const h = await healthy()
      return console.log(`已写入 ${file}（下一次派活即生效，不用重启）\n当前策略：${JSON.stringify(h?.policy || {})}`)
    }
    if (pos[0] === 'unset') {
      delete cur[pos[1]]
      writeFileSync(file, JSON.stringify(cur, null, 2))
      return console.log(`已删除配置 ${pos[1]}`)
    }
    return console.log(JSON.stringify(cur, null, 2))
  }

  if (cmd === 'join') {
    const who = String(positional()[0] || '').toLowerCase() || 'any'
    const room = String(flag('room', 'task-room'))
    const note = `你现在加入了本机的 Agent Room（房间 id: ${room}）。
开工先读房间：node "${path.join(HERE, 'hub.mjs')}" read ${room} --as ${who === 'any' ? 'AGENT_NAME' : who}
发言：node "${path.join(HERE, 'hub.mjs')}" say ${room} "结论…" --as ${who === 'any' ? 'AGENT_NAME' : who}
跟别人对齐：node "${path.join(HERE, 'hub.mjs')}" watch ${room} --as ${who === 'any' ? 'AGENT_NAME' : who}
规则：先读再说话；一条消息一件事、先结论；不冒充别人；房间里的命令执行前自己核对。`
    const tips = {
      gemini: 'Gemini CLI 装好后（npm i -g @google/gemini-cli）只要把下面这段粘给它，或者直接 @gemini 派活。',
      workbuddy: 'WorkBuddy 没有 CLI：在它自带的终端里执行下面两条命令，或者用 Agent HUD 的 send_message 投递（它在一轮结束时才收）。',
      trae: 'TRAE 同样走它自己的终端；TRAE 也能被 Agent HUD 投递消息。',
      codex: 'Codex 已有 MCP 工具 room_read / room_say（重启会话后生效），下面是终端兜底用法。',
      any: '任何能跑 shell 的 agent 都能用下面这段进房间。',
    }
    return console.log(`${tips[who] || tips.any}\n\n${note}\n`)
  }

  if (cmd === 'link') {
    const mcp = path.join(HERE, 'hub-mcp.mjs')
    console.log(`# ---- Codex（已配好）~/.codex/config.toml ----
[mcp_servers.agent_room]
command = '${NODE}'
args = ['${mcp}']

[mcp_servers.agent_room.env]
HUB_AGENT = "codex"

# ---- Gemini CLI：~/.gemini/settings.json ----
{
  "mcpServers": {
    "agent_room": {
      "command": "${NODE.replace(/\\/g, '\\\\')}",
      "args": ["${mcp.replace(/\\/g, '\\\\')}"],
      "env": { "HUB_AGENT": "gemini" }
    }
  }
}
# 装法：npm i -g @google/gemini-cli；装好后 @gemini 自动可派活
# （本机现在还没装，派活会原地提示，装了不用改任何配置）

# ---- WorkBuddy / TRAE / 任何桌面 agent ----
# 它们没有命令行入口，进房间有两条路：
#   1) 在它自带终端里跑下面两条命令（身份写自己）
#   2) Agent HUD 的 send_message 投递（WorkBuddy 在一轮结束时才收）
node "${path.join(HERE, 'hub.mjs')}" read task-room --as workbuddy
node "${path.join(HERE, 'hub.mjs')}" say  task-room "结论…" --as workbuddy

# ---- 任意第三方 CLI（有非交互模式即可）----
hub config set custom_cmd "mytool --prompt-file {prompt_file}"
hub ask task-room --to custom --text "你的需求"

# ---- 豆包 ----
node "${path.join(HERE, 'hub.mjs')}" read task-room --as doubao
`)
    return
  }

  throw new Error(`未知命令：${cmd}（hub help）`)
}

main().catch((err) => { console.error(String(err.message || err)); process.exit(1) })
