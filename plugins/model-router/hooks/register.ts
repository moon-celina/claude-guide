import type { EngineInterface, Register } from 'claude-code'

// 작업 종류에 따라 메인 대화의 모델을 고른다 (공식 Mods API의 turn.step 이벤트).
// - 서브에이전트 요청은 건드리지 않는다 (에이전트 정의의 model이 따로 정한다).
// - 한 턴 안에서는 모델을 바꾸지 않는다: 턴의 첫 요청에서 정하고 도구 단계에도 그대로 쓴다.
// - 실제로 답한 모델은 API 응답의 usage.model로 확인한다.

type Alias = 'haiku' | 'sonnet' | 'opus'
type Mode = 'off' | 'auto' | Alias
type Choice = { model: Alias; reason: string; how: 'auto' | 'manual' }
type Check = { asked: Alias; answered: string; ok: boolean; reason: string; how: string }

const ALIASES: readonly Alias[] = ['haiku', 'sonnet', 'opus']
const NAME: Record<Alias, string> = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus' }

// 규칙: 위에서부터 먼저 맞는 것을 쓴다. 아무것도 안 맞으면 Sonnet.
const RULES: readonly { model: Alias; reason: string; test: (t: string) => boolean }[] = [
  {
    model: 'opus',
    reason: '복잡한 설계·여러 파일 분석',
    test: t =>
      /설계|아키텍처|구조\s*(를|을)?\s*(짜|잡|바꾸|분석)|여러\s*(파일|폴더)|전체\s*(코드|구조|프로젝트)|연결(된|관계)|원인\s*(분석|찾)|리팩터|architecture|design|refactor|root cause|across (files|the codebase)/i.test(t),
  },
  {
    model: 'haiku',
    reason: '파일명 정리·단순 분류·짧은 요약',
    test: t =>
      t.length <= 300 &&
      /파일\s*(명|이름)|이름\s*(바꿔|변경|정리)|분류|짧게|한\s*줄|간단히\s*요약|요약해|rename|classify|categori[sz]e|short summary|tl;?dr/i.test(t),
  },
]

function classify(text: string): { model: Alias; reason: string } {
  for (const r of RULES) if (r.test(text)) return { model: r.model, reason: r.reason }
  return { model: 'sonnet', reason: '일반 코드 수정·문서 작성 (기본값)' }
}

const familyOf = (id: string): Alias | undefined => ALIASES.find(a => id.toLowerCase().includes(a))

async function getMode($: EngineInterface): Promise<Mode> {
  const v = await $.store.get('mode')
  if (v == null) return 'auto' // 처음 깔면 켜진 상태. 사용자가 끄면 'off'가 저장돼 계속 꺼져 있다
  return v === 'auto' || v === 'off' || (typeof v === 'string' && ALIASES.includes(v as Alias)) ? (v as Mode) : 'off'
}

export const register: Register = on => {
  let pending: { model: Alias; reason: string } | undefined // 방금 보낸 프롬프트의 분류
  const byTurn = new Map<string, Choice | null>() // 턴마다 고른 모델 (null = 손대지 않음)
  let lastSessionModel: string | undefined // /model 변경 감지용
  let lastCheck: Check | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'model-route',
      description: '작업별 모델 자동 선택: on | off | haiku | sonnet | opus | status',
      argumentHint: 'on | off | haiku | sonnet | opus | status',
    })
    lastSessionModel = await $.session.model()
    return next(e)
  })

  on('command.run', { command: 'model-route' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'on' || arg === 'auto') {
      await $.store.set('mode', 'auto')
      lastSessionModel = await $.session.model()
      return { text: '모델 자동 선택을 켰어요. 다음 요청부터 작업 종류에 맞춰 Haiku·Sonnet·Opus 중에서 골라요.' }
    }
    if (arg === 'off') {
      await $.store.set('mode', 'off')
      return { text: '모델 자동 선택을 껐어요. 이제 /model에서 고른 모델만 써요. 상태 줄에는 계속 실제로 답한 모델이 보여요.' }
    }
    if (ALIASES.includes(arg as Alias)) {
      await $.store.set('mode', arg)
      return { text: `${NAME[arg as Alias]}로 고정했어요 (수동 선택이 자동보다 우선). 자동으로 돌아가려면 /model-route on` }
    }
    const mode = await getMode($)
    const lines = [
      `모드: ${mode === 'off' ? '꺼짐' : mode === 'auto' ? '자동' : `수동 고정 (${NAME[mode]})`}`,
      `/model 설정: ${await $.session.model()}`,
      lastCheck
        ? `마지막 요청: ${NAME[lastCheck.asked]} 요청 → 실제로 답한 모델 ${lastCheck.answered} ${lastCheck.ok ? '✓ 일치' : '✗ 불일치'} (${lastCheck.how}: ${lastCheck.reason})`
        : '마지막 요청: 아직 이 모드가 바꾼 요청이 없어요',
      '규칙: 설계·여러 파일 분석 → Opus / 파일명 정리·분류·짧은 요약(300자 이하) → Haiku / 그 밖 → Sonnet',
    ]
    return { text: lines.join('\n') }
  })

  on('prompt.submit', async ($, e, next) => {
    if (!e.command && !e.isMeta) pending = classify(e.text)
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  on('turn.step', async function* ($, e, next) {
    if (e.agentId) return yield* next(e) // 서브에이전트는 손대지 않음

    let choice = byTurn.get(e.turnId)
    if (choice === undefined) {
      choice = null
      const mode = await getMode($)
      const sessionModel = await $.session.model()
      if (mode === 'auto' && lastSessionModel !== undefined && sessionModel !== lastSessionModel) {
        // 사용자가 /model을 바꿨다 → 수동 선택 우선: 자동 선택을 멈춘다
        await $.store.set('mode', 'off')
        $.ui.toast(`/model이 ${sessionModel}(으)로 바뀐 것을 보고 자동 선택을 멈췄어요. 다시 켜려면 /model-route on`)
      } else if (mode === 'auto' && pending) {
        choice = { ...pending, how: 'auto' }
      } else if (mode !== 'off' && mode !== 'auto') {
        choice = { model: mode, reason: '사용자가 고정', how: 'manual' }
      }
      lastSessionModel = sessionModel
      pending = undefined
      byTurn.set(e.turnId, choice)
      if (byTurn.size > 50) byTurn.delete(byTurn.keys().next().value as string)
    }
    if (!choice) {
      // 자동 선택이 꺼져 있어도: 실제로 답한 모델을 상태 줄에 띄운다 (응답에 이미 있는 값만 읽음)
      const plain = yield* next(e)
      const answered = plain?.usage?.model
      if (answered) $.ui.status(`실제 모델: ${answered}`)
      return plain
    }

    const label = `${choice.how === 'auto' ? '자동' : '수동'}: ${NAME[choice.model]} (${choice.reason})`
    $.ui.status(`모델 ${label}`)

    let chunks = 0
    let result
    try {
      const stream = next({ ...e, model: choice.model })
      while (true) {
        const step = await stream.next()
        if (step.done) { result = step.value; break }
        chunks += 1
        yield step.value
      }
    } catch (err) {
      if (chunks > 0) throw err
      // 응답이 시작되기 전에 실패: 원래 모델로 다시 보낸다
      byTurn.set(e.turnId, null)
      $.ui.toast(`${NAME[choice.model]} 요청이 실패해서 원래 모델(${e.model})로 다시 보냈어요: ${String(err).slice(0, 160)}`)
      $.ui.status(`모델 ${e.model} (선택 실패 → 원래 모델)`)
      return yield* next(e)
    }

    if (result && result.stopReason === null && chunks === 0) {
      $.ui.toast(`${NAME[choice.model]} 요청에 응답이 오지 않았어요. 계속 그러면 /model-route off 로 끄세요.`)
    }
    const answered = result?.usage?.model
    if (answered) {
      const ok = familyOf(answered) === choice.model
      lastCheck = { asked: choice.model, answered, ok, reason: choice.reason, how: choice.how === 'auto' ? '자동' : '수동' }
      $.ui.status(`모델 ${label} ${ok ? '✓' : '✗'} ${answered}`)
      if (!ok) $.ui.toast(`${NAME[choice.model]}을(를) 요청했지만 실제로는 ${answered}이(가) 답했어요.`)
    }
    return result
  })
}
