import { describe, it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { RequestInboxItem, RequestInboxSnapshot } from '../../types'

// 카드는 '더 보기' 펼침에 useState 를 쓴다. DOM 테스트 환경이 없어 훅만 단순 구현으로 바꿔 함수로 부른다
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => [typeof init === 'function' ? (init as () => T)() : init, () => {}]
  }
})

const { default: RequestInboxCard, INBOX_VISIBLE, inboxVisible, moreLabel, relativeTime, rowActions, sourceNotes, statusLabel } = await import(
  './RequestInboxCard'
)
const { click, findButton } = await import('./testTree')

const NOW = new Date('2026-11-27T06:00:00.000Z')

const item = (id: string, over: Partial<RequestInboxItem> = {}): RequestInboxItem => ({
  id,
  source: 'jira',
  kind: 'assigned',
  title: `${id} 제목`,
  ref: id,
  actor: null,
  excerpt: null,
  url: `https://acme.atlassian.net/browse/${id}`,
  requestedAt: null,
  firstSeenAt: '2026-11-27T05:00:00.000Z',
  status: 'todo',
  ...over
})

const snap = (over: Partial<RequestInboxSnapshot> = {}): RequestInboxSnapshot => ({
  items: [
    item('ICA-1'),
    item('ICA-2', { kind: 'mention', actor: '을', excerpt: '@나 확인 부탁', requestedAt: '2026-11-27T03:00:00.000Z' }),
    item('app #3', { id: 'pr', source: 'bitbucket', kind: 'review', title: '로그인', actor: '갑' })
  ],
  jira: { state: 'ok', error: null },
  bitbucket: { state: 'ok', error: null },
  syncedAt: null,
  ...over
})

const noop = (): void => {}
const handlers = { onOpen: noop, onToTodo: noop, onDismiss: noop, onOpenSettings: noop }

describe('RequestInboxCard', () => {
  it('행 머리는 종류·요청자·시각, 그 아래 출처·제목·멘션 미리보기를 그린다', () => {
    const html = renderToStaticMarkup(
      <RequestInboxCard snapshot={snap()} now={NOW} busyIds={[]} error={null} {...handlers} />
    )
    expect(html).toContain('나에게 온 요청')
    expect(html).toContain('담당')
    expect(html).toContain('멘션')
    expect(html).toContain('리뷰')
    expect(html).toContain('app #3')
    expect(html).toContain('“@나 확인 부탁”')
    // 받은편지함 모양: 머리 줄에 종류 칩 → 요청자 → 상대 시각
    expect(html).toMatch(/멘션<\/span><span[^>]*>을<\/span><span[^>]*>3시간 전<\/span>/)
  })

  it('멘션·리뷰의 [할 일로]·[숨기기], 담당의 [확인]·출처 버튼이 그 요청 id 로 부른다', () => {
    const onToTodo = vi.fn()
    const onDismiss = vi.fn()
    const onOpen = vi.fn()
    const props = { now: NOW, busyIds: [], error: null, onOpen, onToTodo, onDismiss, onOpenSettings: noop }
    const mention = RequestInboxCard({ ...props, snapshot: snap({ items: [item('ICA-2', { kind: 'mention' })] }) })
    click(findButton(mention, '할 일로'))
    click(findButton(mention, '숨기기'))
    click(findButton(mention, 'ICA-2'))
    expect(onToTodo).toHaveBeenCalledWith('ICA-2')
    expect(onDismiss).toHaveBeenCalledWith('ICA-2')
    expect(onOpen).toHaveBeenCalledWith('ICA-2')

    // 작업 카드에 이미 보이는 담당 지정은 [할 일로] 를 두지 않는다. [확인] 이 숨기기와 같은 동작이다
    const assigned = RequestInboxCard({ ...props, snapshot: snap({ items: [item('ICA-1')] }), trackedKeys: new Set(['ICA-1']) })
    expect(() => findButton(assigned, '할 일로')).toThrow()
    click(findButton(assigned, '확인'))
    expect(onDismiss).toHaveBeenLastCalledWith('ICA-1')

    // 작업 카드에 없는 담당 지정(기한 없는 할 일 상태·다른 프로젝트)은 할 일로 추적할 수 있다
    const untracked = RequestInboxCard({ ...props, snapshot: snap({ items: [item('OPS-3')] }), trackedKeys: new Set(['ICA-1']) })
    expect(() => findButton(untracked, '확인')).toThrow()
    click(findButton(untracked, '할 일로'))
    expect(onToTodo).toHaveBeenLastCalledWith('OPS-3')
  })

  it('행 동작: 작업 카드에 보이는 담당은 [확인], 그 밖 담당·멘션·리뷰는 [할 일로]·[숨기기], 끝난 요청은 [숨기기] 만', () => {
    const tracked = new Set(['ICA-1'])
    expect(rowActions({ kind: 'assigned', status: 'todo', ref: 'ICA-1' }, tracked)).toEqual(['confirm'])
    expect(rowActions({ kind: 'assigned', status: 'doing', ref: 'ICA-1' }, tracked)).toEqual(['confirm'])
    expect(rowActions({ kind: 'assigned', status: 'todo', ref: 'ICA-9' }, tracked)).toEqual(['toTodo', 'dismiss'])
    expect(rowActions({ kind: 'assigned', status: 'todo', ref: 'ICA-1' })).toEqual(['toTodo', 'dismiss'])
    // 멘션은 같은 이슈가 작업 카드에 있어도 답이 필요하다
    expect(rowActions({ kind: 'mention', status: 'todo', ref: 'ICA-1' }, tracked)).toEqual(['toTodo', 'dismiss'])
    expect(rowActions({ kind: 'review', status: null, ref: 'app #3' }, tracked)).toEqual(['toTodo', 'dismiss'])
    expect(rowActions({ kind: 'assigned', status: 'done', ref: 'ICA-1' }, tracked)).toEqual(['dismiss'])
    expect(rowActions({ kind: 'review', status: 'done', ref: 'app #3' })).toEqual(['dismiss'])
    // 멘션은 티켓이 끝났어도 답이 필요할 수 있어 끝난 것으로 보지 않는다
    expect(rowActions({ kind: 'mention', status: 'done', ref: 'ICA-1' })).toEqual(['toTodo', 'dismiss'])
  })

  it('상태 글자: 티켓은 할 일·처리중·해결됨, 리뷰는 할 일·처리함, 모르면 없음', () => {
    expect(statusLabel({ kind: 'assigned', status: 'todo' })).toBe('할 일')
    expect(statusLabel({ kind: 'assigned', status: 'doing' })).toBe('처리중')
    expect(statusLabel({ kind: 'assigned', status: 'done' })).toBe('해결됨')
    expect(statusLabel({ kind: 'review', status: 'todo' })).toBe('할 일')
    expect(statusLabel({ kind: 'review', status: 'done' })).toBe('처리함')
    expect(statusLabel({ kind: 'assigned', status: null })).toBeNull()
  })

  it('끝난 요청은 접어 두고 건수에서 빼며 펼칠 거리로 알린다. 해결된 티켓의 멘션은 남은 요청이다', () => {
    const html = renderToStaticMarkup(
      <RequestInboxCard
        snapshot={snap({
          items: [
            item('PR-9', { kind: 'review', source: 'bitbucket', status: 'done' }),
            item('ICA-8', { status: 'done' }),
            item('ICA-7', { kind: 'mention', status: 'done' }),
            item('ICA-6', { status: 'doing' })
          ]
        })}
        now={NOW}
        busyIds={[]}
        error={null}
        {...handlers}
      />
    )
    expect([...html.matchAll(/data-request="([^"]+)"/g)].map((m) => m[1])).toEqual(['ICA-7', 'ICA-6'])
    expect(html).toMatch(/나에게 온 요청<span[^>]*>2<\/span>/)
    expect(html).toContain('끝난 요청 2건 더 보기')
  })

  it('남은 요청이 없고 끝난 요청만 있으면 빈 문구와 끝난 요청 펼치기를 함께 보인다', () => {
    const html = renderToStaticMarkup(
      <RequestInboxCard snapshot={snap({ items: [item('ICA-8', { status: 'done' })] })} now={NOW} busyIds={[]} error={null} {...handlers} />
    )
    expect(html).toContain('새로 온 요청이 없어요')
    expect(html).toContain('끝난 요청 1건 더 보기')
  })

  it('펼칠 거리 문구', () => {
    expect(moreLabel(0, 0)).toBeNull()
    expect(moreLabel(2, 0)).toBe('남은 요청 2건 더 보기')
    expect(moreLabel(0, 3)).toBe('끝난 요청 3건 더 보기')
    expect(moreLabel(2, 3)).toBe('남은 요청 2건 · 끝난 요청 3건 더 보기')
  })

  it('처리 중인 요청의 버튼은 잠근다', () => {
    const tree = RequestInboxCard({
      snapshot: snap({ items: [item('ICA-1'), item('ICA-2', { kind: 'mention' })] }),
      now: NOW,
      busyIds: ['ICA-1', 'ICA-2'],
      error: null,
      ...handlers,
      trackedKeys: new Set(['ICA-1'])
    })
    expect(findButton(tree, '할 일로').props.disabled).toBe(true)
    expect(findButton(tree, '확인').props.disabled).toBe(true)
  })

  it(`${INBOX_VISIBLE}건을 넘으면 접어 두고 남은 요청 n건을 보인다`, () => {
    const items = Array.from({ length: INBOX_VISIBLE + 2 }, (_, i) => item(`ICA-${i + 10}`))
    const html = renderToStaticMarkup(
      <RequestInboxCard snapshot={snap({ items })} now={NOW} busyIds={[]} error={null} {...handlers} />
    )
    expect(html).toContain('남은 요청 2건 더 보기')
    expect(html).not.toContain(`ICA-${INBOX_VISIBLE + 11}`)
  })

  it('비었으면 빈 문구를, 둘 다 연결되지 않았으면 카드를 그리지 않는다', () => {
    const empty = renderToStaticMarkup(
      <RequestInboxCard snapshot={snap({ items: [] })} now={NOW} busyIds={[]} error={null} {...handlers} />
    )
    expect(empty).toContain('새로 온 요청이 없어요')
    const none = snap({ items: [], jira: { state: 'not_connected', error: null }, bitbucket: { state: 'not_connected', error: null } })
    expect(inboxVisible(none)).toBe(false)
    expect(inboxVisible(null)).toBe(false)
    expect(renderToStaticMarkup(<RequestInboxCard snapshot={none} now={NOW} busyIds={[]} error={null} {...handlers} />)).toBe('')
  })

  it('원본 오류와 워크스페이스 미지정만 안내하고, 미연결은 말하지 않는다', () => {
    expect(
      sourceNotes(
        snap({
          jira: { state: 'error', error: '토큰 만료' },
          bitbucket: { state: 'no_workspace', error: null }
        })
      )
    ).toEqual([
      { text: 'Jira: 토큰 만료', tone: 'error' },
      { text: 'Bitbucket 워크스페이스를 정하면 리뷰 요청도 모아요.', tone: 'hint' }
    ])
    expect(sourceNotes(snap({ bitbucket: { state: 'not_connected', error: null } }))).toEqual([])
  })

  it('워크스페이스가 정해져 있고 오류가 없으면 안내 줄·설정 링크를 그리지 않는다', () => {
    const html = renderToStaticMarkup(
      <RequestInboxCard snapshot={snap()} now={NOW} busyIds={[]} error={null} {...handlers} />
    )
    expect(html).not.toContain('워크스페이스를 정하면')
    expect(html).not.toContain('설정 →')
  })

  it('워크스페이스가 없거나 원본 오류면 설정으로 가는 링크를 붙인다', () => {
    const onOpenSettings = vi.fn()
    for (const s of [
      snap({ bitbucket: { state: 'no_workspace', error: null } }),
      snap({ jira: { state: 'error', error: '토큰 만료' } })
    ]) {
      const tree = RequestInboxCard({ snapshot: s, now: NOW, busyIds: [], error: null, ...handlers, onOpenSettings })
      click(findButton(tree, '설정 →'))
    }
    expect(onOpenSettings).toHaveBeenCalledTimes(2)
  })
})

describe('relativeTime', () => {
  it('분·시간·일 단위로 줄인다', () => {
    expect(relativeTime(null, NOW)).toBeNull()
    expect(relativeTime('깨진 값', NOW)).toBeNull()
    expect(relativeTime('2026-11-27T05:59:40.000Z', NOW)).toBe('방금')
    expect(relativeTime('2026-11-27T05:15:00.000Z', NOW)).toBe('45분 전')
    expect(relativeTime('2026-11-27T01:00:00.000Z', NOW)).toBe('5시간 전')
    expect(relativeTime('2026-11-24T06:00:00.000Z', NOW)).toBe('3일 전')
  })
})
