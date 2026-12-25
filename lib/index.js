// Opensky for dsh-go — conversational touch-screen vision agent.
// Core loop driven by the assistant via opensky_vision_step tool; native panel is read-only status.
import { spawn } from 'node:child_process'
import {
  planNextSteps,
  gridToPixels,
  isRepeatBatch,
  RISKY_EFFECTS,
  PlanError,
} from './planner.js'

export const name = 'dsh-go-vision-pilot'
export const inject = ['llm', 'attachments']

const BRIDGE_RELAY = '/opt/dsh-app/phone/relay.cjs'
const BRIDGE_CONFIG = '/var/lib/dsh-app/phone/bridge.json'

class PhoneBridge {
  constructor() {
    this.proc = null
    this.buf = ''
    this.seq = 1
    this.pending = new Map()
    this.sessionId = 'opensky-vision'
    this.turnCounter = 1
  }

  async ensure() {
    if (this.proc && this.proc.exitCode === null) return
    this.buf = ''
    this.pending.clear()
    this.proc = spawn(process.execPath, [BRIDGE_RELAY, BRIDGE_CONFIG], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, NODE_OPTIONS: '' },
    })
    this.proc.stdout.on('data', (d) => this._onData(d))
    this.proc.on('exit', () => {
      for (const p of this.pending.values()) p.reject(new Error('手机桥接已断开'))
      this.pending.clear()
    })
    const init = await this._rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'dsh-go-vision-pilot', version: '0.1.0' },
    })
    this.capV = init?.capabilities?.experimental?.['dsh-go/phone-caller']?.v === 1
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  }

  _onData(d) {
    this.buf += d.toString('utf8')
    let idx
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx)
      this.buf = this.buf.slice(idx + 1)
      try {
        const msg = JSON.parse(line)
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          msg.error ? reject(new Error(msg.error.message || 'RPC error')) : resolve(msg.result)
        }
      } catch {}
    }
  }

  _rpc(method, params = {}, meta) {
    const id = this.seq++
    const payload = { jsonrpc: '2.0', id, method, params }
    if (meta && this.capV) {
      payload.params = { ...params, _meta: { 'dsh-go/phone-caller': { v: 1, ...meta, callId: `opensky-${id}` } } }
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`桥接请求超时: ${method}`))
        }
      }, 120_000)
      timer.unref?.()
      this.proc.stdin.write(JSON.stringify(payload) + '\n')
    })
  }

  async callTool(name, args, sessionId) {
    await this.ensure()
    if (sessionId) this.sessionId = sessionId
    const meta = { sessionId: this.sessionId, runId: `opensky:${this.turnCounter}` }
    const res = await this._rpc('tools/call', { name, arguments: args }, meta)
    const texts = []
    let image
    for (const c of res?.content || []) {
      if (c.type === 'image' && c.data) image = { base64: c.data, mediaType: c.mimeType || 'image/jpeg' }
      else if (c.type === 'text') texts.push(c.text)
    }
    // Release phone run lock immediately after each atomic bridge call so we never hold locks across turns
    try {
      await this._rpc('dsh-go/phone-run-end', { v: 1, sessionId: meta.sessionId, runId: meta.runId, completion: 'completed' }, meta)
    } catch {}
    this.turnCounter++
    if (res?.isError && name !== 'screen') throw new Error(texts.join(' ') || `${name} 执行失败`)
    return { text: texts.join('\n'), image, isError: res?.isError === true }
  }

  close() {
    try { this.proc?.kill() } catch {}
  }
}

function imageDimensions(buf) {
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) { off++; continue }
      const marker = buf[off + 1]
      if (marker >= 0xc0 && marker <= 0xc3) {
        return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) }
      }
      off += 2 + buf.readUInt16BE(off + 2)
    }
  }
  return { width: 585, height: 1300 }
}

function parseObservationScreen(text) {
  const m = /屏幕\s+(s\d+)/.exec(text || '')
  return m ? m[1] : null
}

function parseTapSpace(text, fallback) {
  const m = /tap_xy[^\d]*(\d+)\s*[×x]\s*(\d+)/.exec(text || '')
  return m ? { width: Number(m[1]), height: Number(m[2]) } : fallback
}

function describeStep(s) {
  if (s.action === 'tap') return `点击 ${s.label ? `「${s.label}」` : `(${s.x},${s.y})`}`
  if (s.action === 'long_press') return `长按 (${s.x},${s.y})`
  if (s.action === 'swipe') return `滑动 (${s.x},${s.y})→(${s.x2},${s.y2})`
  if (s.action === 'text') return `输入「${s.text.slice(0, 24)}」${s.submit ? '+发送' : ''}`
  if (s.action === 'key') return `按键 ${s.text}`
  if (s.action === 'wait') return `等待 ${s.ms}ms`
  if (s.action === 'done') return `完成：${s.summary}`
  return s.action
}

export function apply(ctx) {
  let services = { llm: ctx.llm, attachments: ctx.attachments }

  const bridge = new PhoneBridge()
  // Approval tokens for sensitive batches the user explicitly confirmed in chat.
  const approvedHashes = new Set()
  const batchHash = (steps) => JSON.stringify(steps.map(({ action, x, y, text }) => ({ action, x, y, text })))

  const state = {
    status: 'idle',
    task: '',
    stepsLog: [],
    message: '在对话里直接说你想让我用手机做什么即可（例如「用视觉操控看看快手评论区」）。',
  }

  async function captureScreen(scopeSessionId, taskHint = '') {
    let res = await bridge.callTool('screen', { image: true, detail: true }, scopeSessionId)
    if (!res.image) {
      // If foreground is DSH itself or blocked, switch to a target app first
      if (/DSH Go|这是 DSH/.test(res.text)) {
        const pkg = /快手/.test(taskHint) ? 'com.smile.gifmaker' : (/抖音/.test(taskHint) ? 'com.ss.android.ugc.aweme' : (/小黑盒/.test(taskHint) ? 'com.max.xiaoheihe' : null))
        if (pkg) {
          await bridge.callTool('open', { app: pkg }, scopeSessionId)
          await new Promise((r) => setTimeout(r, 2000))
          res = await bridge.callTool('screen', { image: true, detail: true }, scopeSessionId)
        }
      }
      if (!res.image) {
        try { await bridge.callTool('key', { key: 'back' }, scopeSessionId) } catch {}
        await new Promise((r) => setTimeout(r, 800))
        res = await bridge.callTool('screen', { image: true, detail: true }, scopeSessionId)
      }
      if (!res.image) {
        throw new Error('截屏被拒：' + res.text.slice(0, 200))
      }
    }
    const buf = Buffer.from(res.image.base64, 'base64')
    const dims = imageDimensions(buf)
    const space = parseTapSpace(res.text, dims)
    let imageRef
    if (services.attachments?.saveImages) {
      const refs = await services.attachments.saveImages([{ data: buf, mediaType: res.image.mediaType, name: 'opensky-screen.jpg' }])
      imageRef = refs?.[0]
    }
    return { width: space.width, height: space.height, imageRef, screenId: parseObservationScreen(res.text), rawText: res.text }
  }

  async function executeStepOnPhone(step, snap, sessionId) {
    const run = (tool, args) => bridge.callTool(tool, args)
    for (let attempt = 0; attempt < 2; attempt++) {
      // Fresh observation right before acting to minimize stale-frame rejection on video screens
      const fresh = await captureScreen(sessionId, '')
      const w = fresh.width, h = fresh.height, sId = fresh.screenId || snap.screenId
      try {
        if (step.action === 'tap' || step.action === 'long_press') {
          const { x, y } = gridToPixels(w, h, step.x, step.y)
          await run('tap_xy', { ...(sId ? { observation: sId } : {}), x, y, action: step.action === 'tap' ? 'tap' : 'long' })
        } else if (step.action === 'swipe') {
          // On full-screen video players, use scroll tool or swipe via tap_xy with fresh screen
          const p1 = gridToPixels(w, h, step.x, step.y)
          const p2 = gridToPixels(w, h, step.x2, step.y2)
          try {
            await run('tap_xy', { ...(sId ? { observation: sId } : {}), x: p1.x, y: p1.y, action: 'swipe', x2: p2.x, y2: p2.y, duration_ms: step.duration_ms })
          } catch (e2) {
            // Fallback to accessible scroll if tap_xy was refused
            await run('scroll', { direction: step.y2 < step.y ? 'down' : 'up' })
          }
        } else if (step.action === 'key') {
          await run('key', { key: step.text })
        } else if (step.action === 'wait') {
          await new Promise((r) => setTimeout(r, step.ms))
        }
        return // success
      } catch (err) {
        if (attempt === 1) {
          // Last-resort fallback for scroll/swipe refusal
          if (step.action === 'swipe') {
            await run('scroll', { direction: step.y2 < step.y ? 'down' : 'up' }).catch(() => {})
            return
          }
          throw err
        }
      }
    }
  }

  async function runAgentLoop({ task, sessionId, maxTurns = 10, provider = 'workbuddy', model = 'deepseek-v4.1-flash', signal }) {
    state.task = task
    state.status = 'running'
    state.message = '运行中…'
    const history = []
    let lastBatch = null
    const executedCount = { n: 0 }

    // Proactively open target app on first round so we don't get stuck on DSH's own screen
    if (/快手/.test(task)) {
      try { await bridge.callTool('key', { key: 'home' }, sessionId); await new Promise((r) => setTimeout(r, 800)); await bridge.callTool('open', { app: 'com.smile.gifmaker' }, sessionId); await new Promise((r) => setTimeout(r, 2500)) } catch {}
    } else if (/抖音/.test(task)) {
      try { await bridge.callTool('open', { app: 'com.ss.android.ugc.aweme' }, sessionId); await new Promise((r) => setTimeout(r, 2500)) } catch {}
    }
    for (let round = 1; round <= maxTurns; round++) {
      if (signal?.aborted) {
        state.status = 'stopped'
        state.message = '已中断。'
        break
      }
      const snap = await captureScreen(sessionId, task)
      let plan
      try {
        plan = await planNextSteps({ llm: services.llm }, {
          provider,
          model,
          task,
          historyText: history.slice(-14).join('\n'),
          imageRef: snap.imageRef,
          signal,
        })
      } catch (e) {
        if (e instanceof PlanError && round < maxTurns) {
          history.push(`[系统提示] 上一批计划未通过校验：${e.message}。${e.hint || ''} 请重新输出合法计划。`)
          continue
        }
        throw e
      }

      const steps = plan.steps
      if (steps.length === 1 && steps[0].action === 'done') {
        state.status = 'done'
        state.message = steps[0].summary
        history.push(`[完成] ${steps[0].summary}`)
        state.stepsLog = [...history]
        return { status: 'done', summary: steps[0].summary, history: history.slice(-12), executedCount: executedCount.n }
      }

      // Sensitive action gate: pause and let assistant ask the human in chat.
      const risky = steps.filter((s) => RISKY_EFFECTS.has(s.effect))
      const hash = batchHash(steps)
      if (risky.length > 0 && !approvedHashes.has(hash)) {
        state.status = 'paused'
        state.message = `待用户批准敏感动作：${risky.map(describeStep).join('、')}`
        state.stepsLog = [...history]
        return {
          status: 'need_confirmation',
          summary: `需要用户确认后才能继续：接下来计划执行「${steps.map(describeStep).join(' → ')}」（副作用类型：${[...new Set(risky.map((s) => s.effect))].join(',')}）。请用中文简短询问用户是否同意，用户同意后以相同 task 再次调用本工具并传 confirmHash="${hash}"。`,
          pendingSteps: steps.map(describeStep),
          confirmHash: hash,
          history: history.slice(-12),
        }
      }

      if (isRepeatBatch(lastBatch, steps)) {
        // Nudge model via history to change strategy instead of stopping immediately
        history.push(`[系统提示] 你刚才已经执行过完全相同的动作（${steps.map(describeStep).join(' → ')}），但屏幕没有变化。请换一种操作（如换坐标、先滑动、按 back 返回，或确认是否已到目标）或输出 done。`)
        lastBatch = null
        continue
      }

      state.message = `第 ${round} 轮：${steps.map(describeStep).join(' → ')}`
      for (const step of steps) {
        if (signal?.aborted) break
        if (step.action === 'done') {
          history.push(`[完成] ${step.summary}`)
          state.status = 'done'
          state.message = step.summary
          state.stepsLog = [...history]
          return { status: 'done', summary: step.summary, history: history.slice(-12), executedCount: executedCount.n }
        }
        await executeStepOnPhone(step, snap, sessionId)
        history.push(`[第${round}轮] ${describeStep(step)}`)
        executedCount.n++
        if (step.action !== 'wait') await new Promise((r) => setTimeout(r, 900))
      }
      approvedHashes.delete(hash)
      lastBatch = steps
      state.stepsLog = [...history]
    }

    state.status = 'paused'
    state.message = `已执行到最大轮数（${maxTurns} 轮），目前进展：${history.slice(-3).join('；')}`
    return { status: 'max_turns', summary: state.message, history: history.slice(-12), executedCount: executedCount.n }
  }

  ctx.inject(['dshGo'], (dctx) => {
    // Read-only status panel (zero manual steps required)
    dctx.dshGo.panel('vision-pilot', {
      view: () => ({
        v: 2,
        type: 'stack',
        title: '视觉领航 · 运行记录',
        accent: 'teal',
        children: [
          { type: 'callout', text: state.message, tone: 'info' },
          { type: 'steps', items: state.stepsLog.slice(-12).map((t) => ({ label: t.slice(0, 48), status: 'done' })) },
        ],
      }),
      data: (scope, emit) => {
        const push = () => emit({ message: state.message })
        push()
        const t = setInterval(push, 2000)
        return () => clearInterval(t)
      },
    })
    dctx.on('dispose', () => bridge.close())
  })

  ctx.inject(['tools'], (tctx) => {
    tctx.tools.register({
      name: 'vision_pilot_step',
      description: '自主视觉手机操控（移植自 Opensky）：一次调用内自动循环「截屏→视觉模型看图找坐标→执行触控→看新截图」，直到完成或遇到敏感操作。适合快手/抖音播放器、游戏等读不到无障碍控件的应用。返回 status="done" 时任务完成；返回 status="need_confirmation" 时请在聊天中用一句话问用户是否批准该敏感步骤，用户同意后用相同 task 并带 confirmHash 再次调用即可续跑。',
      parameters: {
        type: 'object',
        required: ['task'],
        properties: {
          task: { type: 'string', description: '要完成的手机操作任务，用中文清楚描述目标（如：打开快手进入我的作品，看看最新评论说了什么并告诉我）' },
          maxTurns: { type: 'number', description: '最多自动看屏-操作轮数，默认 8，上限 20' },
          confirmHash: { type: 'string', description: '仅当上一轮返回 need_confirmation 且用户已在聊天中明确同意时，传入返回的 confirmHash 以继续执行该敏感批次' },
          model: { type: 'string', description: '视觉模型 ID，默认 workbuddy 的 deepseek-v4.1-flash（识图快、便宜）' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => [{ type: 'text', text: typeof value?.summary === 'string' ? `${value.summary}\n${JSON.stringify({ status: value.status, confirmHash: value.confirmHash || '' })}` : JSON.stringify(value) }],
      },
      timeoutMs: 300_000,
      async execute(args, exec) {
        if (args.confirmHash) approvedHashes.add(String(args.confirmHash))
        const sid = exec?.agent?.session?.id
        const maxTurns = Math.min(20, Math.max(1, Math.round(args.maxTurns || 8)))
        try {
          const r = await runAgentLoop({
            task: String(args.task || ''),
            sessionId: sid,
            maxTurns,
            model: args.model ? String(args.model) : 'deepseek-v4.1-flash',
            provider: 'workbuddy',
            signal: exec?.signal,
          })
          return JSON.parse(JSON.stringify(r))
        } catch (e) {
          state.status = 'error'
          state.message = '运行出错：' + String(e.message || e)
          return { status: 'error', summary: String(state.message), history: [] }
        }
      },
    })
  })
}
