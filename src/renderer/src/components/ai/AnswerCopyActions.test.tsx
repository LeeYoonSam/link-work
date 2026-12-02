import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ReactElement, ReactNode } from 'react'

// AI 답변 아래 전체 복사·요약 복사 버튼이 무엇을 클립보드에 넣는지 고정한다.
// DOM 테스트 환경이 없어 IssueTree.keyboard.test.tsx 와 같이 훅을 단순 구현으로 바꾸고 컴포넌트를 함수로 부른다.

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => [typeof init === 'function' ? (init as () => T)() : init, () => {}],
    useRef: <T,>(init: T) => ({ current: init }),
    useEffect: () => {}
  }
})

const showToast = vi.fn()
vi.mock('../ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ui')>()
  return { ...actual, showToast: (...args: unknown[]) => showToast(...args) }
})

const { AnswerCopyActions } = await import('./AiChatView')

type ButtonProps = { onClick: () => void; children: ReactNode }

function buttons(): ButtonProps[] {
  const root = AnswerCopyActions({ message: { id: 7, content: '## 답변\n본문' } }) as ReactElement<{ children: ReactElement<ButtonProps>[] }>
  return root.props.children.map((b) => b.props)
}

const writeText = vi.fn<(text: string) => Promise<void>>()
const summarizeMessage = vi.fn()

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined)
  summarizeMessage.mockReset()
  showToast.mockReset()
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  vi.stubGlobal('window', { api: { ai: { summarizeMessage } } })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('AnswerCopyActions', () => {
  it('전체 복사는 답변 원문을 그대로 복사하고 AI 를 부르지 않는다', async () => {
    buttons()[0].onClick()
    await flush()
    expect(writeText).toHaveBeenCalledWith('## 답변\n본문')
    expect(summarizeMessage).not.toHaveBeenCalled()
  })

  it('요약 복사는 메시지 id 로 요약을 받아 복사한다', async () => {
    summarizeMessage.mockResolvedValue({ ok: true, text: '결론\n- 핵심' })
    buttons()[1].onClick()
    await flush()
    expect(summarizeMessage).toHaveBeenCalledWith(7)
    expect(writeText).toHaveBeenCalledWith('결론\n- 핵심')
  })

  it('요약 실패는 복사하지 않고 오류를 알린다', async () => {
    summarizeMessage.mockResolvedValue({ ok: false, error: '다른 AI 작업이 진행 중입니다.' })
    buttons()[1].onClick()
    await flush()
    expect(writeText).not.toHaveBeenCalled()
    expect(showToast).toHaveBeenCalledWith({ message: '요약하지 못했습니다: 다른 AI 작업이 진행 중입니다.' })
  })

  it('요약 뒤 복사가 거부되면 다시 누르라고 알린다', async () => {
    summarizeMessage.mockResolvedValue({ ok: true, text: '결론' })
    writeText.mockRejectedValue(new Error('Document is not focused'))
    buttons()[1].onClick()
    await flush()
    expect(showToast).toHaveBeenCalledWith({ message: '요약은 만들었지만 복사하지 못했습니다. 다시 누르면 복사합니다.' })
  })
})
