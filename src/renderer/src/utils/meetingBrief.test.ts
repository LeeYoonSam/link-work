import { describe, expect, it } from 'vitest'
import { buildMeetingBriefBody, buildMeetingBriefMarkdown } from './meetingBrief'
import type { MeetingSummary } from '../types'

const BASE: MeetingSummary = {
  id: 1,
  meeting_id: 5,
  tldr: null,
  keywords: [],
  topics: [],
  key_points: [],
  decisions: [],
  action_items: [],
  open_questions: [],
  next_steps: [],
  model: null,
  generated_at: '2026-11-20 11:00:00'
}

describe('buildMeetingBriefBody', () => {
  it('결론 → 결정사항 → 액션아이템 → 미결 질문 → 다룬 주제 순으로 구획을 만든다', () => {
    const md = buildMeetingBriefBody({
      ...BASE,
      tldr: '배포 일정을 확정했다.',
      keywords: ['배포', 'QA'],
      topics: [{ title: '배포 일정', start_ms: 65000, points: ['금요일 배포 제안'] }],
      decisions: [{ text: '금요일에 배포한다', at_ms: 754000 }],
      action_items: [
        { text: '릴리스 노트 작성', assignee: '김철수', due: '2026-11-30', at_ms: 125000 },
        { text: 'QA 일정 공유', todo_id: 3 }
      ],
      open_questions: [{ text: '핫픽스 담당', at_ms: null }]
    })
    expect(md).toBe(
      [
        '## 결론',
        '',
        '배포 일정을 확정했다.',
        '',
        '## 결정사항',
        '',
        '- 금요일에 배포한다',
        '',
        '## 액션아이템',
        '',
        '- [ ] 릴리스 노트 작성 (김철수 · 2026-11-30)',
        '- [x] QA 일정 공유',
        '',
        '## 미결 질문',
        '',
        '- 핫픽스 담당',
        '',
        '## 다룬 주제',
        '',
        '- 배포 일정'
      ].join('\n')
    )
  })

  it('주제별 포인트·키워드·근거 시각은 넣지 않는다', () => {
    const md = buildMeetingBriefBody({
      ...BASE,
      keywords: ['배포'],
      topics: [{ title: '배포 일정', start_ms: 65000, points: ['금요일 배포 제안'] }],
      decisions: [{ text: '금요일에 배포한다', at_ms: 754000 }]
    })
    expect(md).not.toContain('금요일 배포 제안')
    expect(md).not.toContain('키워드')
    expect(md).not.toContain('12:34')
    expect(md).not.toContain('01:05')
  })

  it('내용이 없는 구획은 제목도 넣지 않는다', () => {
    const md = buildMeetingBriefBody({ ...BASE, tldr: '결론만 있다.' })
    expect(md).toBe('## 결론\n\n결론만 있다.')
    expect(buildMeetingBriefBody(BASE)).toBe('')
  })

  it('구버전 요약은 다음 단계를 넣고 핵심 포인트는 넣지 않는다', () => {
    const md = buildMeetingBriefBody({
      ...BASE,
      tldr: '예전 요약',
      key_points: ['핵심 A'],
      next_steps: ['다음 D']
    })
    expect(md).not.toContain('핵심 A')
    expect(md).toContain('## 다음 단계\n\n- 다음 D')
    expect(md).not.toContain('## 다룬 주제')
  })

  it('항목 안의 줄바꿈은 한 줄로 편다', () => {
    const md = buildMeetingBriefBody({ ...BASE, decisions: [{ text: '금요일에\n배포한다', at_ms: null }] })
    expect(md).toContain('- 금요일에 배포한다')
  })
})

describe('buildMeetingBriefMarkdown', () => {
  it('제목 → 메타 줄 → 본문 순으로 붙인다', () => {
    const md = buildMeetingBriefMarkdown('주간 회의', '2026-11-20 10:00 · 1분', { ...BASE, tldr: '결론.' })
    expect(md).toBe('# 주간 회의\n\n2026-11-20 10:00 · 1분\n\n## 결론\n\n결론.\n')
  })

  it('요약이 없으면 제목과 메타 줄만 낸다', () => {
    expect(buildMeetingBriefMarkdown('주간 회의', '1분', null)).toBe('# 주간 회의\n\n1분\n')
  })
})
