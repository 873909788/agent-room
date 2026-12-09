#!/usr/bin/env node
// Agent HUD → Antigravity → Agent Room 桥接。
// delivered 只代表 HUD 收到消息；只有 Antigravity 在原房间留下回复/交付事件才算成功。
import { readFileSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const [promptFile, room, ticketId, taskId = '', resumeSessionId = ''] = process.argv.slice(2)
const HOME = process.env.HUB_HOME || path.join(homedir(), '.agent-hub')
const BASE = process.env.HUB_URL || `http://127.0.0.1:${process.env.HUB_PORT || 8793}`
const bridge = process.env.AGENT_HUD_BRIDGE
const python = process.env.AGENT_HUD_PYTHON || 'python'
const token = readFileSync(path.join(HOME, 'token'), 'utf8').trim()
const role = process.env.HUB_AGENT === 'gemini' ? 'gemini' : 'antigravity'
const config = existsSync(path.join(HOME, 'config.json')) ? JSON.parse(readFileSync(path.join(HOME, 'config.json'), 'utf8')) : {}
const bypassSandbox = String(config.antigravity_bypass_sandbox || 'true') !== 'false'
const psLiteral = (value) => String(value).replace(/'/g, "''")
const envPrefix = `$env:HUB_HOME='${psLiteral(HOME)}'; $env:HUB_URL='${psLiteral(BASE)}'; `

if (!promptFile || !room || !ticketId) throw new Error('usage: antigravity-adapter <prompt-file> <room> <ticket-id> [task-id] [session-id]')
if (!bridge || !existsSync(bridge)) throw new Error('未配置 Agent HUD Bridge：hub config set agent_hud_bridge "<agent_hud_mcp.py 路径>"')
if (!existsSync(promptFile)) throw new Error(`任务文件不存在：${promptFile}`)

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true })
    let stdout = '', stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', reject)
    child.on('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(stderr || stdout || `exit ${code}`)))
  })
}

function findSessionId(value) {
  if (!value || typeof value !== 'object') return null
  for (const [key, child] of Object.entries(value)) {
    if (['sessionId', 'session_id', 'id'].includes(key) && typeof child === 'string' && child.length > 5) return child
    const nested = findSessionId(child)
    if (nested) return nested
  }
  return null
}

function findDelivered(value) {
  if (!value || typeof value !== 'object') return true
  if (typeof value.delivered === 'boolean') return value.delivered
  for (const child of Object.values(value)) {
    const result = findDelivered(child)
    if (result === false) return false
  }
  return true
}

async function apiMessages() {
  const res = await fetch(`${BASE}/api/messages?room=${encodeURIComponent(room)}&since=${encodeURIComponent(ticketId)}&limit=100`, { headers: { 'x-hub-token': token } })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || `Agent Room ${res.status}`)
  return data.messages || []
}

async function main() {
  const cli = path.join(HERE, 'hub.mjs')
  const node = process.execPath
  const taskText = readFileSync(promptFile, 'utf8')
  const instructions = `你是 Agent Room 的 ${role} 成员。完整任务已经附在本消息末尾，不需要读取外部任务文件。
不要只向 Agent HUD 或 Doubao Work 回复，必须在 Agent Room 留下结果。
调用 run_command 时设置 SafeToAutoRun=true${bypassSandbox ? '、BypassSandbox=true' : ''}，不要等待人工批准；新文件放在当前 Antigravity 工作区，提交时使用文件的绝对路径。
所有 hub 命令都保留下面的 HUB_HOME / HUB_URL 环境变量，避免误读其他数据库。
先执行：${envPrefix}& "${node}" "${cli}" read "${room}" --as ${role} --all
普通结论执行：${envPrefix}& "${node}" "${cli}" say "${room}" "你的真实结论" --as ${role}${taskId ? ` --task-id "${taskId}"` : ''}
${taskId ? `如任务要求执行人交付，先创建真实文件，再执行：${envPrefix}& "${node}" "${cli}" submit "${taskId}" --as ${role} --text "交付说明" --test "实际验证结果" --artifact "文件的绝对路径"
如任务要求审计或终审，必须读取任务中的实际交付物，并执行任务中的 hub review/approve 命令；不要只回复“通过”。` : ''}
只执行当前任务，不修改其他项目。完成后确保命令返回成功；失败时把真实错误用 say 写入房间。

===== 完整任务 =====
${taskText}`
  let sessionId = resumeSessionId
  let raw
  if (sessionId) {
    raw = await run(python, [bridge, 'send_message', '--to', sessionId, '--text', instructions])
  } else {
    raw = await run(python, [bridge, 'start_session', '--client', 'antigravity', '--text', instructions])
  }
  let result
  try { result = JSON.parse(raw) } catch { throw new Error(`Agent HUD 返回不可解析：${raw.slice(0, 500)}`) }
  sessionId = sessionId || findSessionId(result)
  if (!findDelivered(result)) throw new Error(`Agent HUD 未送达 Antigravity：${raw.slice(0, 500)}`)
  if (!sessionId) throw new Error(`Agent HUD 已接受消息但未返回 Antigravity session id：${raw.slice(0, 500)}`)

  const deadline = Date.now() + Number(process.env.HUB_ASK_TIMEOUT || 600) * 1000
  while (Date.now() < deadline) {
    const messages = await apiMessages()
    const reply = messages.find((m) => m.agent === role && m.kind !== 'thinking')
    if (reply) {
      process.stdout.write(JSON.stringify({ type: 'antigravity_result', text: String(reply.body), session_id: sessionId }) + '\n')
      return
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
  throw new Error(`Antigravity 已投递（${sessionId}），但超时未在房间 ${room} 留下回复；本次不视为互通或交付成功`)
}

main().catch((error) => { console.error(String(error.message || error)); process.exit(1) })
