// Action model adapted from Opensky (MIT License, https://github.com/saadkamal/opensky).
// Uses Opensky's 0–1000 relative coordinate grid and `effect` side-effect gating,
// mapped onto touch-screen primitives.

export const TOUCH_ACTIONS = [
  'tap',
  'long_press',
  'swipe',
  'text',
  'key',
  'wait',
  'done',
]

// Side-effect classes ported from Opensky's controls/cost.
export const EFFECTS = ['none', 'pay', 'delete', 'send', 'move', 'run', 'agree']
export const RISKY_EFFECTS = new Set(['pay', 'delete', 'send', 'move', 'agree'])

const MAX_STEPS = 4
const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
const inGrid = (v) => isNum(v) && v >= 0 && v <= 1000

export class PlanError extends Error {
  constructor(message, hint) {
    super(message)
    this.hint = hint
  }
}

/**
 * Validate a model-proposed batch. Mirrors Opensky's `validate` contract:
 * reject the WHOLE batch before dispatching any single input.
 */
export function validateSteps(raw) {
  const list = Array.isArray(raw) ? raw : raw?.steps
  if (!Array.isArray(list) || list.length === 0) {
    throw new PlanError('步骤为空', '请输出 steps 数组，包含 1–4 个动作；若任务已完成请给一个 done 动作。')
  }
  if (list.length > MAX_STEPS) {
    throw new PlanError('单批步骤过多', `每批最多 ${MAX_STEPS} 步，做完一批先看新截图再继续。`)
  }
  return list.map((s, idx) => {
    if (!s || typeof s !== 'object') throw new PlanError(`第 ${idx + 1} 步不是对象`, '每步必须是 JSON 对象。')
    const action = s.action
    if (!TOUCH_ACTIONS.includes(action)) {
      throw new PlanError(`不支持的动作 ${action}`, `只允许：${TOUCH_ACTIONS.join(' / ')}`)
    }
    const effect = EFFECTS.includes(s.effect) ? s.effect : 'none'
    const step = { action, effect }
    if (action === 'tap' || action === 'long_press') {
      if (!inGrid(s.x) || !inGrid(s.y)) {
        throw new PlanError(`${action} 缺少合法坐标`, '请给 0 到 1000 之间的整数 x、y。')
      }
      step.x = Math.round(s.x)
      step.y = Math.round(s.y)
      if (s.label) step.label = String(s.label).slice(0, 40)
    } else if (action === 'swipe') {
      if (!inGrid(s.x) || !inGrid(s.y) || !inGrid(s.x2) || !inGrid(s.y2)) {
        throw new PlanError('swipe 需要 x, y, x2, y2', '四个坐标都取 0–1000。')
      }
      step.x = Math.round(s.x)
      step.y = Math.round(s.y)
      step.x2 = Math.round(s.x2)
      step.y2 = Math.round(s.y2)
      step.duration_ms = Math.min(2000, Math.max(100, Math.round(s.duration_ms || 400)))
    } else if (action === 'text') {
      if (typeof s.text !== 'string' || s.text.length === 0) {
        throw new PlanError('text 动作为空', '请提供要输入的非空 text。')
      }
      step.text = s.text.slice(0, 500)
      if (inGrid(s.x) && inGrid(s.y)) {
        step.x = Math.round(s.x)
        step.y = Math.round(s.y)
      }
      if (typeof s.submit === 'boolean') step.submit = s.submit
    } else if (action === 'key') {
      const allowedKeys = ['back', 'home', 'recents', 'notifications']
      if (!allowedKeys.includes(s.text)) {
        throw new PlanError(`不支持的按键 ${s.text}`, `按键只能是：${allowedKeys.join(' / ')}`)
      }
      step.text = s.text
    } else if (action === 'wait') {
      step.ms = Math.min(8000, Math.max(200, Math.round(s.ms || 1000)))
    } else if (action === 'done') {
      step.summary = typeof s.summary === 'string' ? s.summary.slice(0, 300) : (s.text ? String(s.text).slice(0, 300) : '任务完成')
    }
    return step
  })
}

/**
 * Convert 0–1000 grid coords to screenshot pixel coords (Opensky's toScreen logic).
 */
export function gridToPixels(width, height, gx, gy) {
  return {
    x: Math.min(width - 1, Math.max(0, Math.round((gx * width) / 1000))),
    y: Math.min(height - 1, Math.max(0, Math.round((gy * height) / 1000))),
  }
}

// Detect near-identical consecutive batches (ported from Opensky's `repeats`).
export function isRepeatBatch(before, now) {
  if (!Array.isArray(before) || before.length !== now.length) return false
  return now.every((step, i) => {
    const old = before[i]
    return step.action === old.action
      && (step.text ?? '') === (old.text ?? '')
      && Math.abs((step.x ?? 0) - (old.x ?? 0)) <= 25
      && Math.abs((step.y ?? 0) - (old.y ?? 0)) <= 25
  })
}

export const TOOL_SPEC = {
  type: 'function',
  name: 'touch_plan',
  description: `Plan 1–${MAX_STEPS} ordered touch-screen actions on Android. Coordinates use a 0–1000 grid (top-left 0,0; bottom-right 1000,1000).`,
  parameters: {
    type: 'object',
    required: ['steps'],
    properties: {
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_STEPS,
        items: {
          type: 'object',
          required: ['action', 'effect'],
          properties: {
            action: { type: 'string', enum: TOUCH_ACTIONS },
            x: { type: 'number', minimum: 0, maximum: 1000 },
            y: { type: 'number', minimum: 0, maximum: 1000 },
            x2: { type: 'number', minimum: 0, maximum: 1000 },
            y2: { type: 'number', minimum: 0, maximum: 1000 },
            duration_ms: { type: 'number' },
            text: { type: 'string', description: 'Input text, key name (back/home/recents/notifications), or summary for done.' },
            label: { type: 'string', description: 'Short human-readable label of the target button for logging.' },
            submit: { type: 'boolean', description: 'For text action: press enter/send after typing.' },
            ms: { type: 'number', description: 'For wait action: milliseconds (200–8000).' },
            summary: { type: 'string', description: 'For done action: concise answer or completion summary.' },
            effect: { type: 'string', enum: EFFECTS, description: 'pay: buys/pays. delete: deletes. send: sends/posts/shares. agree: grants permission/accepts terms. move: moves/reorders. Otherwise none.' },
          },
        },
      },
    },
  },
}
