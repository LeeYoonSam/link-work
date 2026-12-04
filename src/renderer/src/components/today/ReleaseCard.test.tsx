import { describe, it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import ReleaseCard, { dDayLabel, shortDayLabel } from './ReleaseCard'
import { dayKind, holidayMap, laneText, packEvents, qaSpan, trainDays, workDays } from './ReleaseTrainTimeline'
import type { JiraRow, NextRelease } from './releaseModel'
import { collect, click, findButton } from './testTree'

const row = (over: Partial<JiraRow> & Pick<JiraRow, 'key'>): JiraRow => ({
  summary: '결제 화면 수정',
  status: '진행 중',
  statusCategory: 'indeterminate',
  review: false,
  duedate: null,
  overdue: false,
  dueToday: false,
  signaled: false,
  revealable: true,
  ...over
})

const release = (over: Partial<NextRelease> = {}): NextRelease => ({
  version: '4.177.0',
  date: '2026-11-24',
  dDay: 5,
  linked: true,
  noteId: 12,
  jiraVersionId: '10501',
  qaStart: '2026-11-19',
  qaEnd: '2026-11-23',
  phase: 'qa',
  totalCount: 40,
  mine: { total: 5, done: 3, review: 1, progress: 1, todo: 0 },
  rows: [
    row({ key: 'ICA-812', signaled: true }),
    row({ key: 'ICA-790', status: '코드 리뷰', review: true, summary: '리뷰 대기' })
  ],
  moreCount: 2,
  train: {
    from: '2026-11-19',
    to: '2026-12-02',
    lanes: [
      { version: '4.177.0', date: '2026-11-24', qaStart: '2026-11-19', qaEnd: '2026-11-23', isNext: true },
      { version: '4.178.0', date: '2026-12-01', qaStart: '2026-11-24', qaEnd: '2026-11-30', isNext: false }
    ]
  },
  ...over
})

const noop = (): void => {}

describe('ReleaseCard', () => {
  it('버전·D-day·날짜, 트레인 레인, 내 작업 막대, 행, 외 n건 을 그린다', () => {
    const html = renderToStaticMarkup(<ReleaseCard release={release()} onOpenIssue={noop} onOpenRelease={noop} />)
    expect(html).toContain('4.177.0')
    expect(html).toContain('D-5')
    expect(html).toContain('11/24(화)')
    expect(html).toContain('data-lane="4.177.0" data-next="true"')
    expect(html).toContain('data-lane="4.178.0" data-next="false"')
    // 오늘(11/19 = 배포 11/24 의 D-5) 칸은 첫 칸이다
    expect(html).toContain('data-today-col="1"')
    expect(html).toContain('다음 배포 4.177.0: QA 11/19~11/23 (근무일 3일), 배포 11/24(화)')
    expect(html).toContain('오늘</span>')
    expect(html).toContain('내 작업 5건: 완료 3 · 리뷰 1 · 진행 1')
    expect(html).toContain('ICA-812')
    expect(html).toContain('ICA-790')
    expect(html).toContain('외 2건 →')
    // 신호에 올라간 행은 표식만 붙는다
    const r812 = html.slice(html.indexOf('data-issue="ICA-812"'), html.indexOf('data-issue="ICA-790"'))
    expect(r812).toContain('먼저 챙길 항목')
    expect(html.slice(html.indexOf('data-issue="ICA-790"'))).not.toContain('먼저 챙길 항목')
  })

  it('Jira 릴리스와 연결 안 되면 그 문구와 일정만 보인다', () => {
    const html = renderToStaticMarkup(
      <ReleaseCard
        release={release({ linked: false, version: null, totalCount: null, rows: [], moreCount: 0, noteId: null, jiraVersionId: null })}
        onOpenIssue={noop}
        onOpenRelease={noop}
      />
    )
    expect(html).toContain('Jira 릴리스와 연결 안 됨')
    expect(html).toContain('버전 미정')
    expect(html).toContain('data-testid="release-train"')
    expect(html).not.toContain('내 작업')
  })

  it('내 작업이 0건이면 빈 막대 없이 문구 한 번만 보인다. 범례에는 같은 색 점이 붙는다', () => {
    const zero = renderToStaticMarkup(
      <ReleaseCard release={release({ mine: { total: 0, done: 0, review: 0, progress: 0, todo: 0 }, rows: [], moreCount: 0 })} onOpenIssue={noop} onOpenRelease={noop} />
    )
    expect(zero).not.toContain('role="img"')
    expect(zero.match(/내 작업/g) ?? []).toHaveLength(1)
    expect(zero).toContain('이 배포에 든 내 작업이 없어요')
    const html = renderToStaticMarkup(<ReleaseCard release={release()} onOpenIssue={noop} onOpenRelease={noop} />)
    expect(html).toMatch(/rounded-full bg-green-500"><\/span>완료 3/)
    expect(html).toContain('max-w-60 flex-1')
  })

  it('행은 키 · 제목 바로 뒤 상태 배지의 1줄 모양이다(내 Jira 작업 카드와 같음)', () => {
    const html = renderToStaticMarkup(<ReleaseCard release={release()} onOpenIssue={noop} onOpenRelease={noop} />)
    const r = html.slice(html.indexOf('data-issue="ICA-790"'))
    expect(r.indexOf('ICA-790')).toBeLessThan(r.indexOf('리뷰 대기'))
    expect(r.indexOf('리뷰 대기')).toBeLessThan(r.indexOf('코드 리뷰'))
  })

  it('mineKnown=false 면 내 작업 막대·빈 문구 대신 불러오기 안내 한 줄', () => {
    const html = renderToStaticMarkup(
      <ReleaseCard release={release({ mineKnown: false })} onOpenIssue={noop} onOpenRelease={noop} />
    )
    expect(html).toContain('Jira를 불러오면 이 배포의 내 작업이 보여요')
    expect(html).not.toContain('role="img"')
    expect(html).not.toContain('내 작업이 없어요')
    expect(html).not.toContain('data-issue=')
  })

  it('배포를 모르는 까닭에 따라 빈 문구가 다르다', () => {
    const r = (reason: 'not_connected' | 'load_failed' | null): string =>
      renderToStaticMarkup(<ReleaseCard release={null} onOpenIssue={noop} onOpenRelease={noop} unknownReason={reason} />)
    expect(r('not_connected')).toContain('Jira를 연결하면 다음 배포가 보여요')
    expect(r('load_failed')).toContain('Jira를 불러오면 다음 배포가 보여요')
    expect(r(null)).toContain('예정된 배포가 없어요')
  })

  it('예정된 배포가 없으면 빈 문구를 보인다', () => {
    expect(renderToStaticMarkup(<ReleaseCard release={null} onOpenIssue={noop} onOpenRelease={noop} />)).toContain(
      '예정된 배포가 없어요'
    )
  })

  it('D-1 이하는 빨간 배지다', () => {
    expect(renderToStaticMarkup(<ReleaseCard release={release({ dDay: 1 })} onOpenIssue={noop} onOpenRelease={noop} />)).toContain(
      'bg-red-50 text-red-700'
    )
  })

  it('이슈 키를 누르면 onOpenIssue, 외 n건 을 누르면 onOpenRelease 를 부른다', () => {
    const onOpenIssue = vi.fn()
    const onOpenRelease = vi.fn()
    const tree = ReleaseCard({ release: release(), onOpenIssue, onOpenRelease })
    click(findButton(tree, 'ICA-790'))
    expect(onOpenIssue).toHaveBeenCalledWith(expect.objectContaining({ key: 'ICA-790' }))
    click(findButton(tree, '외 2건'))
    expect(onOpenRelease).toHaveBeenCalledTimes(1)
    expect(collect(tree).filter((e) => e.type === 'button')).toHaveLength(3)
  })

  it('같은 날 배포와 다음 버전 QA 시작이 겹치면 오늘 줄에 두 버전을 함께 보인다', () => {
    const html = renderToStaticMarkup(
      <ReleaseCard release={release({ dDay: 0, phase: 'release_day' })} onOpenIssue={noop} onOpenRelease={noop} />
    )
    const today = html.slice(html.indexOf('data-testid="train-today"'))
    expect(today.indexOf('4.177.0')).toBeLessThan(today.indexOf('4.178.0'))
    expect(today).toContain('배포')
    expect(today).toContain('QA 시작')
  })

  it('행사는 버전 레인 아래 일정 줄에 그리고, 오늘 걸친 행사는 오늘 줄에 제목으로 보인다', () => {
    const base = release()
    const html = renderToStaticMarkup(
      <ReleaseCard
        release={release({ train: { ...base.train!, events: [{ id: 'bf', title: '블프 본 이벤트', start: '2026-11-19', end: '2026-11-20' }] } })}
        onOpenIssue={noop}
        onOpenRelease={noop}
      />
    )
    expect(html).toContain('data-bar="event"')
    expect(html).toContain('일정 블프 본 이벤트 11/19~11/20')
    const today = html.slice(html.indexOf('data-testid="train-today"'), html.indexOf('aria-label="릴리스 트레인"'))
    expect(today).toContain('블프 본 이벤트')
  })

  it('이전 배포 레인은 지난 배포로 적고 배포 표식을 회색으로 낮춘다', () => {
    const html = renderToStaticMarkup(
      <ReleaseCard
        release={release({
          train: {
            from: '2026-11-17',
            to: '2026-11-25',
            lanes: [
              { version: '4.176.0', date: '2026-11-17', qaStart: null, qaEnd: null, isNext: false },
              { version: '4.177.0', date: '2026-11-24', qaStart: '2026-11-19', qaEnd: '2026-11-23', isNext: true }
            ]
          }
        })}
        onOpenIssue={noop}
        onOpenRelease={noop}
      />
    )
    expect(html).toContain('지난 배포 4.176.0: QA 일정 없음, 배포 11/17(화)')
    const prev = html.slice(html.indexOf('data-lane="4.176.0"'), html.indexOf('data-lane="4.177.0"'))
    expect(prev).toContain('지난 배포')
    expect(prev).toContain('bg-gray-200 text-gray-500')
  })

  it('헬퍼: D-day·날짜·트레인 칸', () => {
    expect(dDayLabel(0)).toBe('D-day')
    expect(dDayLabel(5)).toBe('D-5')
    expect(dDayLabel(-1)).toBe('D+1')
    expect(shortDayLabel('2026-12-01')).toBe('12/1(화)')
    expect(shortDayLabel(null)).toBe('')
    const range = { from: '2026-11-28', to: '2026-12-02' }
    expect(trainDays(range)).toEqual(['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'])
    // 범위 밖은 잘라 그린다
    expect(qaSpan({ version: null, date: '2026-12-03', qaStart: '2026-11-25', qaEnd: '2026-11-29', isNext: true }, range)).toEqual({ start: 1, end: 2 })
    expect(qaSpan({ version: null, date: '2026-12-03', qaStart: '2026-11-20', qaEnd: '2026-11-21', isNext: true }, range)).toBeNull()
    const ev = (id: string, start: string, end: string) => ({ id, title: id, start, end })
    // 겹치지 않으면 한 줄, 겹치면 다음 줄, 줄 상한(2)을 넘으면 뺀다
    expect(packEvents([ev('a', '2026-12-01', '2026-12-02'), ev('b', '2026-12-02', '2026-12-03'), ev('c', '2026-12-03', '2026-12-04'), ev('d', '2026-12-02', '2026-12-02')]).map((r) => r.map((e) => e.id))).toEqual([
      ['a', 'c'],
      ['b']
    ])
    expect(laneText({ version: null, date: '2026-12-03', qaStart: null, qaEnd: null, isNext: false })).toBe('버전 미정: QA 일정 없음, 배포 12/3(목)')
  })

  it('주말·공휴일: 칸을 빼지 않고 종류를 붙여 칠하며, QA 근무일 수를 툴팁에 쓴다', () => {
    const hmap = holidayMap([{ date: '2026-11-25', name: '임시공휴일' }])
    expect(dayKind('2026-11-21', hmap)).toBe('sat')
    expect(dayKind('2026-11-22', hmap)).toBe('sun')
    expect(dayKind('2026-11-25', hmap)).toBe('holiday')
    expect(dayKind('2026-11-24', hmap)).toBe('work')
    // 11/19(목)~11/23(월): 목·금·월 = 3일
    expect(workDays('2026-11-19', '2026-11-23', hmap)).toBe(3)
    expect(laneText({ version: '4.178.0', date: '2026-12-01', qaStart: '2026-11-24', qaEnd: '2026-11-30', isNext: false }, hmap)).toBe(
      '4.178.0: QA 11/24~11/30 (근무일 4일), 배포 12/1(화)'
    )

    const html = renderToStaticMarkup(
      <ReleaseCard release={release()} onOpenIssue={noop} onOpenRelease={noop} holidays={[{ date: '2026-11-25', name: '임시공휴일' }]} />
    )
    // 14일 범위(11/19~12/2) 모두 그린다 — 주말을 빼지 않는다
    expect(html.match(/data-day="/g)).toHaveLength(14)
    expect(html).toContain('data-day="2026-11-21" data-day-kind="sat"')
    expect(html).toContain('data-day="2026-11-25" data-day-kind="holiday" title="11/25 임시공휴일"')
    // 쉬는 날 바탕: 토·일 2번(11/21·22, 11/28·29) + 공휴일 1 = 5칸. 오늘(11/19)은 근무일이다
    expect(html.match(/data-off-day="/g)).toHaveLength(5)
    expect(html).toContain('공휴일 11/25 임시공휴일')
  })
})
