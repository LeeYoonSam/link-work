// 오늘 대시보드의 '나에게 온 요청' 카드 (docs/ASSISTANT.md §11.6).
// 받은편지함이다. 질문은 "누가 나에게 무엇을 넘겼나, 아직 분류하지 않은 것은?" 하나다. 분류하면 목록에서 빠진다.
// Jira 할당·멘션 댓글과 Bitbucket 리뷰 요청을 한 목록으로 보인다. 행 머리는 종류 · 요청자 · 시각이고, 그 아래 출처 · 원본 상태 · 제목이다.
// 동작은 종류마다 다르다. 담당 지정 이슈가 오늘 화면의 내 Jira 작업·다음 배포 카드에 이미 행으로 보이면 [확인](숨기기와 같다)
// 하나만 둔다 — [할 일로] 를 두면 같은 이슈가 Jira·할 일·업무 공유에 겹쳐 나온다. 그 카드들에 없는 담당(기한 없는 '할 일' 상태,
// 다른 프로젝트 등)과 멘션·리뷰는 [할 일로]·[숨기기] 다.
// 끝난 요청은 접어 두고 '끝난 요청 n건' 으로 펼친다. 둘 다 연결되지 않았으면 카드를 그리지 않는다(연결을 조르지 않는다).
import { useState } from 'react'
import type { InboxSourceStatus, RequestInboxItem, RequestInboxSnapshot, RequestKind, RequestStatus } from '../../types'
import { Card } from '../ui'
import { releaseItemStatus } from '../ui/tokens'
import { CARD_COUNT, CARD_HEAD, ISSUE_KEY, MORE_LINK, ROW, ROW_TITLE } from './todayTokens'

/** 접힌 상태에서 보이는 행 수 */
export const INBOX_VISIBLE = 6

const KIND_LABEL: Record<RequestKind, string> = {
  assigned: '담당',
  mention: '멘션',
  review: '리뷰'
}

const KIND_CLS: Record<RequestKind, string> = {
  assigned: 'bg-blue-50 text-blue-700',
  mention: 'bg-amber-50 text-amber-800',
  review: 'bg-emerald-50 text-emerald-700'
}

const STATUS_CLS: Record<RequestStatus, string> = {
  todo: releaseItemStatus.todo,
  doing: releaseItemStatus.progress,
  done: releaseItemStatus.done
}

/** 상태 글자. 리뷰는 승인했으면 '처리함', 티켓은 '해결됨' 이다. 상태를 모르면 null */
export function statusLabel(item: Pick<RequestInboxItem, 'kind' | 'status'>): string | null {
  if (item.status === 'todo') return '할 일'
  if (item.status === 'doing') return '처리중'
  if (item.status === 'done') return item.kind === 'review' ? '처리함' : '해결됨'
  return null
}

/** 더 할 것이 없는 요청인가. 멘션은 티켓이 끝났어도 답이 필요할 수 있어 끝난 것으로 보지 않는다 */
export function isFinished(item: Pick<RequestInboxItem, 'kind' | 'status'>): boolean {
  return item.status === 'done' && item.kind !== 'mention'
}

/**
 * 행 끝 동작. 끝난 요청은 [숨기기] 하나, 담당 지정 이슈가 작업 카드에 이미 보이면(trackedKeys) [확인] 하나,
 * 그 밖은 [할 일로]·[숨기기]
 */
export function rowActions(
  item: Pick<RequestInboxItem, 'kind' | 'status' | 'ref'>,
  trackedKeys: ReadonlySet<string> = new Set()
): ('toTodo' | 'confirm' | 'dismiss')[] {
  if (isFinished(item)) return ['dismiss']
  if (item.kind === 'assigned' && trackedKeys.has(item.ref)) return ['confirm']
  return ['toTodo', 'dismiss']
}

/** 접힌 목록에서 펼칠 거리 문구. 남은 요청이 넘친 수와 끝난 요청 수. 둘 다 0 이면 null */
export function moreLabel(hiddenPending: number, finished: number): string | null {
  const parts = [hiddenPending > 0 ? `남은 요청 ${hiddenPending}건` : null, finished > 0 ? `끝난 요청 ${finished}건` : null].filter(
    Boolean
  )
  return parts.length > 0 ? `${parts.join(' · ')} 더 보기` : null
}

/** '방금' · 'n분 전' · 'n시간 전' · 'n일 전'. 깨진 값이면 null */
export function relativeTime(iso: string | null, now: Date): string | null {
  if (!iso) return null
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return null
  const min = Math.floor((now.getTime() - t) / 60_000)
  if (min < 1) return '방금'
  if (min < 60) return `${min}분 전`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}시간 전`
  return `${Math.floor(h / 24)}일 전`
}

/** 카드를 그릴지. Jira·Bitbucket 둘 다 연결되지 않았으면 false */
export function inboxVisible(snapshot: RequestInboxSnapshot | null): boolean {
  if (!snapshot) return false
  return snapshot.jira.state !== 'not_connected' || snapshot.bitbucket.state !== 'not_connected'
}

/** 카드 아래 안내 줄. 오류와 워크스페이스 미지정만 말한다(줄마다 설정 > 연동 링크). 연결돼 있고 정상이면, 또 미연결이면 말하지 않는다 */
export function sourceNotes(snapshot: RequestInboxSnapshot): { text: string; tone: 'error' | 'hint' }[] {
  const notes: { text: string; tone: 'error' | 'hint' }[] = []
  const add = (name: string, s: InboxSourceStatus): void => {
    if (s.state === 'error') notes.push({ text: `${name}: ${s.error ?? '불러오지 못했어요'}`, tone: 'error' })
  }
  add('Jira', snapshot.jira)
  add('Bitbucket', snapshot.bitbucket)
  if (snapshot.bitbucket.state === 'no_workspace') {
    notes.push({ text: 'Bitbucket 워크스페이스를 정하면 리뷰 요청도 모아요.', tone: 'hint' })
  }
  return notes
}

function InboxRow({
  item,
  now,
  busy,
  onOpen,
  onToTodo,
  onDismiss,
  trackedKeys
}: {
  item: RequestInboxItem
  now: Date
  busy: boolean
  trackedKeys: ReadonlySet<string>
  onOpen: (id: string) => void
  onToTodo: (id: string) => void
  onDismiss: (id: string) => void
}): React.ReactNode {
  const when = relativeTime(item.requestedAt, now)
  const status = statusLabel(item)
  const finished = isFinished(item)
  const actions = rowActions(item, trackedKeys)
  return (
    <li data-request={item.id} className={`${ROW} ${finished ? 'opacity-60' : ''}`}>
      <div className="min-w-0 flex-1">
        {/* 머리: 무엇이 · 누가 · 언제 */}
        <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[11px] tabular-nums">
          <span className={`shrink-0 rounded px-1 font-medium ${KIND_CLS[item.kind]}`}>{KIND_LABEL[item.kind]}</span>
          {item.actor ? <span className="font-medium text-gray-700">{item.actor}</span> : null}
          {when ? <span className="text-gray-400">{when}</span> : null}
        </p>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <button
            type="button"
            onClick={() => onOpen(item.id)}
            className={`${ISSUE_KEY} hover:bg-indigo-100`}
            title="원본 열기"
          >
            {item.ref}
          </button>
          {item.status && status ? (
            <span className={`shrink-0 rounded px-1 text-[11px] font-medium ${STATUS_CLS[item.status]}`}>{status}</span>
          ) : null}
          <span className={`${ROW_TITLE} max-w-full flex-none basis-auto`}>{item.title}</span>
        </div>
        {item.excerpt ? (
          <p className="mt-0.5 line-clamp-2 break-words text-xs text-gray-500">“{item.excerpt}”</p>
        ) : null}
      </div>
      <span className="flex shrink-0 items-center gap-1">
        {actions.includes('toTodo') ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => onToTodo(item.id)}
            className="rounded-md bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-100 disabled:opacity-50"
          >
            할 일로
          </button>
        ) : null}
        {actions.includes('confirm') ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => onDismiss(item.id)}
            className="rounded-md bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-100 disabled:opacity-50"
            title="오늘 화면 작업 카드에 이미 있어요. 확인하면 목록에서 빠져요"
          >
            확인
          </button>
        ) : null}
        {actions.includes('dismiss') ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => onDismiss(item.id)}
            className="rounded-md px-2 py-0.5 text-xs text-gray-500 transition-colors hover:bg-gray-100 disabled:opacity-50"
            title="목록에서 숨겨요. 다시 보이지 않아요"
          >
            숨기기
          </button>
        ) : null}
      </span>
    </li>
  )
}

export default function RequestInboxCard({
  snapshot,
  now,
  busyIds,
  error,
  onOpen,
  onToTodo,
  onDismiss,
  onOpenSettings,
  trackedKeys = new Set()
}: {
  /** 오늘 화면의 내 Jira 작업·다음 배포 카드에 행으로 보이는 이슈 키. 담당 지정의 [확인] 판정에 쓴다 */
  trackedKeys?: ReadonlySet<string>
  snapshot: RequestInboxSnapshot | null
  now: Date
  busyIds: string[]
  /** 스토어 오류(동기화·처리 실패) */
  error: string | null
  onOpen: (id: string) => void
  onToTodo: (id: string) => void
  onDismiss: (id: string) => void
  onOpenSettings: () => void
}): React.ReactNode {
  const [expanded, setExpanded] = useState(false)
  if (!snapshot || !inboxVisible(snapshot)) return null
  // 남은 요청이 먼저다. 각 묶음 안의 순서(최신순)는 그대로 둔다
  const pending = snapshot.items.filter((i) => !isFinished(i))
  const finished = snapshot.items.filter(isFinished)
  // 접힌 상태: 남은 요청만 INBOX_VISIBLE 행. 펼치면 남은 요청 전부 → 끝난 요청
  const shown = expanded ? [...pending, ...finished] : pending.slice(0, INBOX_VISIBLE)
  const more = moreLabel(pending.length - Math.min(pending.length, INBOX_VISIBLE), finished.length)
  const notes = sourceNotes(snapshot)

  return (
    <Card padding="none">
      <section id="today-inbox" aria-labelledby="today-inbox-title">
        <div className={CARD_HEAD}>
          <h3 id="today-inbox-title" className="text-sm font-semibold text-gray-700">
            나에게 온 요청
            {pending.length > 0 ? <span className={CARD_COUNT}>{pending.length}</span> : null}
          </h3>
        </div>

        {shown.length === 0 ? (
          <p className="px-4 pb-3 text-sm text-gray-400">새로 온 요청이 없어요.</p>
        ) : (
          <ul className="pb-1">
            {shown.map((item) => (
              <InboxRow
                key={item.id}
                item={item}
                now={now}
                busy={busyIds.includes(item.id)}
                onOpen={onOpen}
                onToTodo={onToTodo}
                onDismiss={onDismiss}
                trackedKeys={trackedKeys}
              />
            ))}
          </ul>
        )}

        {more !== null ? (
          <div className="border-t border-gray-100 px-4 py-2 text-right">
            <button type="button" onClick={() => setExpanded(!expanded)} className={MORE_LINK}>
              {expanded ? '접기' : more}
            </button>
          </div>
        ) : null}

        {notes.length > 0 || error ? (
          <div className="space-y-0.5 px-4 pb-3 text-xs">
            {notes.map((n) => (
              <p key={n.text} className={`break-words ${n.tone === 'error' ? 'text-amber-700' : 'text-gray-400'}`}>
                {n.text}
                <button type="button" onClick={onOpenSettings} className={`ml-1 ${MORE_LINK}`}>
                  설정 →
                </button>
              </p>
            ))}
            {error ? <p className="break-words text-amber-700">{error}</p> : null}
          </div>
        ) : null}
      </section>
    </Card>
  )
}
