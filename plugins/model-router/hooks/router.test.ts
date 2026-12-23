import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

// 테스트 전용 가짜 엔진: 요청한 모델이 그대로 답한 것처럼 usage.model을 돌려준다.
const ID: Record<string, string> = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5' }
const asked: string[] = []
const statuses: string[] = []

function engine(on: On, sessionModel: () => string, mode?: string) {
  mock.store(on, mode ? { mode } : {})
  on('command.register', () => ({ value: { command: 'model-route' } }))
  on('session.model', () => ({ value: sessionModel() }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('command.run', () => ({ text: '' }))
  on('ui.status', (_, e) => { statuses.push(e.text ?? ''); return { value: undefined } })
  on('ui.toast', () => ({ value: undefined }))
  on('turn.step', async function* (_, e) {
    asked.push(e.model)
    const model = ID[e.model] ?? e.model
    return {
      turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn' as const,
      usage: { model, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }
  })
}

async function ask($: any, text: string, turnId: string) {
  await $.prompt.submit({ text, wait: false })
  const s = $.turn.step({ turnId, index: 0, model: 'claude-opus-5-5', messageCount: 1 })
  while (true) {
    const step = await s.next()
    if (step.done) return step.value
  }
}

test('자동 모드: 작업 종류에 따라 모델을 고르고 실제 답한 모델을 확인한다', async ($, on) => {
  asked.length = 0
  engine(on, () => 'claude-opus-5-5', 'auto')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const r1 = await ask($, '이 폴더 파일명 정리해줘', 't1')
  const r2 = await ask($, '회사소개 페이지 문서 작성해줘', 't2')
  const r3 = await ask($, '여러 파일이 연결된 구조를 분석해서 설계 바꿔줘', 't3')

  expect(asked).toEqual(['haiku', 'sonnet', 'opus'])
  expect(r1.usage?.model).toBe('claude-haiku-5-5')
  expect(r3.usage?.model).toBe('claude-opus-5-5')
})

test('처음 깔면(저장값 없음) 자동 선택이 켜져 있다', async ($, on) => {
  asked.length = 0
  engine(on, () => 'claude-opus-5-5')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await ask($, '파일명 정리해줘', 't1')
  expect(asked).toEqual(['haiku'])
})

test('꺼짐: 아무것도 바꾸지 않는다', async ($, on) => {
  asked.length = 0
  engine(on, () => 'claude-opus-5-5', 'off')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  statuses.length = 0
  await ask($, '파일명 정리해줘', 't1')
  expect(asked).toEqual(['claude-opus-5-5'])
  expect(statuses).toEqual(['실제 모델: claude-opus-5-5'])
})

test('서브에이전트 요청은 상태 줄을 바꾸지 않는다', async ($, on) => {
  asked.length = 0
  statuses.length = 0
  engine(on, () => 'claude-opus-5-5')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const s = $.turn.step({ turnId: 'a1', index: 0, model: 'claude-haiku-5-5', messageCount: 1, agentId: 'agent-1' })
  while (!(await s.next()).done) { /* */ }
  expect(statuses).toEqual([])
})

test('수동 고정이 자동보다 우선한다', async ($, on) => {
  asked.length = 0
  engine(on, () => 'claude-opus-5-5', 'sonnet')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await ask($, '여러 파일 구조 설계해줘', 't1')
  expect(asked).toEqual(['sonnet'])
})

test('/model을 바꾸면 자동 선택을 멈춘다', async ($, on) => {
  asked.length = 0
  let current = 'claude-opus-5-5'
  engine(on, () => current, 'auto')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  current = 'claude-sonnet-5-5'
  await ask($, '파일명 정리해줘', 't1')
  await ask($, '파일명 정리해줘', 't2')
  expect(asked).toEqual(['claude-opus-5-5', 'claude-opus-5-5'])
})

test('한 턴 안의 도구 단계는 같은 모델을 쓴다', async ($, on) => {
  asked.length = 0
  engine(on, () => 'claude-opus-5-5', 'auto')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await ask($, '파일명 정리해줘', 't1')
  const s = $.turn.step({ turnId: 't1', index: 1, model: 'claude-opus-5-5', messageCount: 3 })
  for await (const _ of s) { /* */ }
  expect(asked).toEqual(['haiku', 'haiku'])
})
