// Vision planning loop adapted from Opensky's headless runner (MIT License).
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
let BlockAssembler
for (const base of ['/opt/dsh/node_modules/', process.cwd() + '/node_modules/']) {
  try { ({ BlockAssembler } = require(base + '@deepseek-ai/dsh-llm')); break } catch {}
}
if (!BlockAssembler) throw new Error('无法加载 @deepseek-ai/dsh-llm，请确认在 DSH 引擎内运行')
import { validateSteps, gridToPixels, isRepeatBatch, RISKY_EFFECTS, PlanError, TOOL_SPEC } from './actions.js'

const SYSTEM_PROMPT = `你是 Opensky 触屏视觉代理。你通过观察 Android 手机屏幕截图，规划下一步触控动作来完成用户任务。

规则：
1. 坐标一律使用 0–1000 的归一化网格：左上角 (0,0)，右下角 (1000,1000)，屏幕中心 (500,500)。根据截图中目标按钮/文字的实际位置估算中心点。
2. 可用动作：
   - tap: {action:"tap", x, y, label?} 点击
   - long_press: {action:"long_press", x, y, label?} 长按
   - swipe: {action:"swipe", x, y, x2, y2, duration_ms?} 从 (x,y) 滑到 (x2,y2)，列表下滑翻页通常 y=700 → y2=300
   - text: {action:"text", text, x?, y?, submit?} 输入文字（若有 x,y 会先点输入框；submit=true 表示输入后回车/搜索）
   - key: {action:"key", text:"back"|"home"|"recents"|"notifications"} 系统按键
   - wait: {action:"wait", ms} 等待加载
   - done: {action:"done", summary} 任务已完成或已到达目标页面，summary 用中文简述结果
3. 每批输出 1–4 步。做完一批会重新截图给你看效果，不要一次假设太多步。
4. 副作用标记 effect（必填）：普通浏览点击用 "none"；会发消息/发评论/分享/发布用 "send"；删除内容用 "delete"；付款下单用 "pay"；授权弹窗点允许用 "agree"。
5. 边界：不要主动执行付款、删除重要文件、发送涉及敏感信息的消息。目标找不到时可以用 back 返回或 swipe 寻找，连续两步画面没变化时换思路。
6. 必须调用 touch_plan 工具返回计划。`

/**
 * Call vision model via engine's LLM service and assemble the tool call.
 */
export async function planNextSteps(ctx, { provider, model, task, historyText, imageRef, signal }) {
  const content = [{
    type: 'text',
    text: `${SYSTEM_PROMPT}\n\n用户任务：${task}${historyText ? `\n\n最近执行记录：\n${historyText}` : ''}\n\n请观察这张最新手机截图，调用 touch_plan 输出下一批动作。`,
  }]
  if (imageRef) content.push({ type: 'image', attachment: imageRef })

  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream({
    provider,
    model,
    messages: [{ role: 'user', content }],
    tools: [TOOL_SPEC],
    maxTokens: 2000,
    purpose: 'opensky-vision-step',
    ...(signal ? { signal } : {}),
  })) {
    assembler.push(chunk)
  }
  const blocks = assembler.blocks()
  const texts = []
  let rawPlan
  for (const b of blocks) {
    if (b.type === 'text' && b.text) texts.push(b.text)
    if ((b.type === 'tool-call' || b.type === 'tool_use') && (b.name === 'touch_plan' || !rawPlan)) {
      let args = b.arguments ?? b.args ?? b.input
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch { continue }
      }
      rawPlan = args
    }
  }
  if (!rawPlan) {
    throw new PlanError('模型没有返回动作计划', '模型只返回了文字：' + (texts.join(' ').slice(0, 120) || '空'))
  }
  const steps = validateSteps(rawPlan)
  return { steps, note: texts.join(' ').slice(0, 120) }
}

export { validateSteps, gridToPixels, isRepeatBatch, RISKY_EFFECTS, PlanError }
