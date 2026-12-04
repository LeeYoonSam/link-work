// 오늘 대시보드 (docs/ASSISTANT.md §11).
// 오늘 챙겨야 할 것을 한눈에 읽는 화면이다. 직접 하는 동작은 할 일 체크·빠른 추가, 이동 링크,
// 회의 브리핑 펼침, 업무 공유 복사, 새로고침뿐이다. 조립은 todayModel(순수 함수)이 하고 이 파일은 데이터 연결과 배치만 한다.
//
// 신호(todayModel 의 signals)는 패널로 그리지 않는다. 헤드라인 선택과 카드 행 강조(signaled)에만 쓰인다.
//
// 배치: DOM 순서는 좁은 창 순서(헤더 → 배포 → 나에게 온 요청 → Jira → 할 일 → 업무 공유 → 일정 → 메모)다.
// 컨테이너 폭이 1000px 이상이면 격자로 일정을 왼쪽 좁은 열에 두고 오른쪽에 배포 → 나에게 온 요청 → [Jira | 할 일] → 업무 공유 를 둔다.
// 나에게 온 요청은 Jira·Bitbucket 이 둘 다 연결되지 않았으면 칸째 그리지 않는다.
import { useEffect, useMemo, useState } from 'react'
import type { AssistantNavigateEvent } from '../../types'
import { useAssistantStore } from '../../stores/assistantStore'
import { useTodayStore } from '../../stores/todayStore'
import { useTodoStore } from '../../stores/todoStore'
import { useJiraBoardStore } from '../../stores/jiraBoardStore'
import { useReleaseNoteStore } from '../../stores/releaseNoteStore'
import { useNavigationStore } from '../../stores/navigationStore'
import { useFocusStore } from '../../stores/focusStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useMeetingNotesStore } from '../../stores/meetingNotesStore'
import { useInboxStore } from '../../stores/inboxStore'
import { localDateKey } from '../todo/todoModel'
import { showToast } from '../ui'
import { openReleaseForVersion, revealInTickets } from '../project/projectNav'
import { RefreshIcon } from '../project/BoardBits'
import { HomeMemos } from '../dashboard/HomeOverview'
import { buildTodayDashboard, type NextRelease, type TodayDashboard } from './todayModel'
import { meetingBriefings } from './MeetingBriefingCard'
import ReleaseCard from './ReleaseCard'
import JiraWorkCard from './JiraWorkCard'
import TodoCard from './TodoCard'
import ScheduleCard, { localClock } from './ScheduleCard'
import WorkShareCard from './WorkShareCard'
import RequestInboxCard, { inboxVisible } from './RequestInboxCard'
import { buildWorkShare } from './shareModel'

// 화면의 '지금' 을 다시 읽는 간격
const NOW_TICK_MS = 60_000

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토']

/** '11월 19일 (목)' */
export function dateHeading(now: Date): string {
  return `${now.getMonth() + 1}월 ${now.getDate()}일 (${WEEKDAYS[now.getDay()]})`
}

/** ISO → 로컬 'HH:mm'. 없거나 깨졌으면 null */
export function syncedClock(iso: string | null): string | null {
  if (!iso) return null
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : localClock(d)
}

const scrollToId = (id: string): boolean => {
  if (typeof document === 'undefined') return false
  const el = document.getElementById(id)
  el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  return el !== null
}

// ── 이동 ──

/** 이슈 → 프로젝트 화면의 그 이슈. 보드에 없으면 티켓 탭만 연다 */
export function openIssue(key: string): void {
  if (!revealInTickets(key)) useNavigationStore.getState().openProjectsTab('tickets')
}

/** 할 일 → 할 일 화면에서 그 항목을 선택한다. 태그 필터가 숨기지 않도록 먼저 푼다 */
export function openTodo(id: number): void {
  const todo = useTodoStore.getState()
  todo.setFilterTagId(null)
  todo.setSelectedTodoId(id)
  useNavigationStore.getState().setView('todos')
}

/** 다음 배포 → 릴리스 탭의 그 릴리스. 대응 릴리스를 모르면 릴리스 탭만 연다 */
export async function openRelease(release: Pick<NextRelease, 'jiraVersionId' | 'noteId'> | null): Promise<void> {
  if (release?.jiraVersionId) {
    await openReleaseForVersion(release.jiraVersionId)
    return
  }
  if (release && release.noteId !== null) {
    useFocusStore.getState().requestFocus({ entity: 'release', id: release.noteId })
  }
  useNavigationStore.getState().openProjectsTab('releases')
}

/** 회의록 → 회의록 화면의 그 회의록. 검색 필터가 숨기지 않도록 먼저 푼다(openInternalLink 의 note 와 같다) */
export function openNote(noteId: number): void {
  const notes = useMeetingNotesStore.getState()
  notes.setFilter({ q: '' })
  void notes.select(noteId)
  useFocusStore.getState().requestFocus({ entity: 'note', id: noteId })
  useNavigationStore.getState().setView('notes')
}

/**
 * 넓은 창의 격자 행. 나에게 온 요청 칸이 없으면 그 행을 비워 두지 않고 아래 카드를 한 행 올린다
 * (빈 트랙에도 gap 이 들어가 배포와 Jira 사이가 벌어진다). Tailwind 가 읽도록 클래스는 문자열 그대로 둔다
 */
export function gridRows(showInbox: boolean): { work: string; share: string; span: string } {
  return showInbox
    ? { work: '@min-[1000px]:row-start-4', share: '@min-[1000px]:row-start-5', span: '@min-[1000px]:row-span-4' }
    : { work: '@min-[1000px]:row-start-3', share: '@min-[1000px]:row-start-4', span: '@min-[1000px]:row-span-3' }
}

/** 나에게 온 요청 → 할 일(마감 오늘, 오늘 화면 빠른 추가와 같다). 성공하면 토스트로 알린다 */
export async function toTodoFromInbox(id: string, now: Date = new Date()): Promise<void> {
  const ok = await useInboxStore.getState().toTodo(id, localDateKey(now))
  if (ok) showToast({ message: '할 일에 추가했어요' })
}

/** 업무 공유 글을 클립보드에 쓰고 토스트로 알린다. 실패해도 화면은 그대로다 */
export async function copyShareText(text: string): Promise<void> {
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    showToast({ message: '업무 공유 내용을 복사했어요' })
  } catch (e) {
    console.warn('[TodayView] 업무 공유 복사 실패', e)
    showToast({ message: '복사하지 못했어요' })
  }
}

/**
 * 알림 클릭 focus 를 대시보드 동작으로 바꾼다. focus 는 'meeting' 하나다 — 그 브리핑을 펼치고 스크롤한다.
 * focus 가 없으면(옛 linkwork://today/... 링크 포함) 오늘 화면만 연다.
 */
export function meetingFocusEventId(focus: AssistantNavigateEvent['focus'] | null): number | null {
  if (!focus || focus.kind !== 'meeting') return null
  const id = Number(focus.id)
  return Number.isInteger(id) && id > 0 ? id : null
}

/**
 * 다음 배포가 없는 까닭이 Jira 를 몰라서인지(TodayDashboard.releaseUnknown). 미연결·기본 프로젝트 없음이면
 * 'not_connected', 그 밖(불러오기 실패·불러오는 중)이면 'load_failed'. 정말 없으면 null
 */
export function releaseUnknownReason(
  d: Pick<TodayDashboard, 'jira' | 'releaseUnknown'>
): 'not_connected' | 'load_failed' | null {
  if (!d.releaseUnknown) return null
  return d.jira.state === 'not_connected' || d.jira.state === 'no_project' ? 'not_connected' : 'load_failed'
}

/**
 * 헤더의 오류 줄. 캘린더 미연결은 일정 카드가 안내하므로 여기서 다시 말하지 않는다 — 실제 오류만 보인다
 */
export function headerErrorText(eventsError: string | null, calendarConnected: boolean, assistantError: string): string {
  const parts: string[] = []
  if (eventsError && calendarConnected) parts.push(`일정: ${eventsError}`)
  if (assistantError) parts.push(assistantError)
  return parts.join(' · ')
}

export default function TodayView({
  now: nowProp
}: {
  // 테스트가 시각을 고정할 때 쓴다. 앱은 넘기지 않는다
  now?: Date
} = {}): React.ReactNode {
  const [tick, setTick] = useState<Date>(() => nowProp ?? new Date())
  const now = nowProp ?? tick

  const assistantToday = useAssistantStore((s) => s.today)
  const assistantError = useAssistantStore((s) => s.error)
  const focus = useAssistantStore((s) => s.focus)
  const regeneratingIds = useAssistantStore((s) => s.meetingRegeneratingIds)
  const events = useTodayStore((s) => s.events)
  const eventsError = useTodayStore((s) => s.eventsError)
  const loading = useTodayStore((s) => s.loading)
  const lastSyncedAt = useTodayStore((s) => s.lastSyncedAt)
  const pastEvents = useTodayStore((s) => s.pastEvents)
  const meetingNotes = useTodayStore((s) => s.meetingNotes)
  const holidays = useTodayStore((s) => s.holidays)
  const activeTodos = useTodoStore((s) => s.activeTodos)
  const completedTodos = useTodoStore((s) => s.completedTodos)
  const todoTags = useTodoStore((s) => s.tags)
  const snapshot = useJiraBoardStore((s) => s.snapshot)
  const boardErrorCode = useJiraBoardStore((s) => s.errorCode)
  const boardLoading = useJiraBoardStore((s) => s.loading)
  const boardError = useJiraBoardStore((s) => s.error)
  const notes = useReleaseNoteStore((s) => s.allNotes)
  const inbox = useInboxStore((s) => s.snapshot)
  const inboxBusyIds = useInboxStore((s) => s.busyIds)
  const inboxError = useInboxStore((s) => s.error)

  const [forceOpenEventId, setForceOpenEventId] = useState<number | null>(null)

  // 진입 때 1번 불러온다. assistant:changed·창 focus 재로드는 stores/dataSync.ts 가 맡는다
  useEffect(() => {
    void useTodayStore.getState().load()
  }, [])

  useEffect(() => {
    if (nowProp) return
    const t = setInterval(() => setTick(new Date()), NOW_TICK_MS)
    return () => clearInterval(t)
  }, [nowProp])

  const calendarConnected = assistantToday ? assistantToday.calendarConnected : eventsError === null

  const dashboard = useMemo(
    () =>
      buildTodayDashboard({
        now,
        events,
        calendarConnected,
        snapshot,
        boardErrorCode,
        boardLoading,
        boardError,
        notes,
        activeTodos,
        completedTodos
      }),
    [now, events, calendarConnected, snapshot, boardErrorCode, boardLoading, boardError, notes, activeTodos, completedTodos]
  )

  const share = useMemo(
    () => buildWorkShare({ now, snapshot, activeTodos, completedTodos, events, pastEvents, notes: meetingNotes }),
    [now, snapshot, activeTodos, completedTodos, events, pastEvents, meetingNotes]
  )

  // 알림 클릭(회의 브리핑)으로 열리면 그 브리핑을 펼치고 스크롤한다
  useEffect(() => {
    if (!focus) return
    const id = meetingFocusEventId(focus)
    if (id !== null) {
      setForceOpenEventId(id)
      setTimeout(() => scrollToId(`meeting-briefing-${id}`), 0)
    }
    useAssistantStore.getState().setFocus(null)
  }, [focus])

  const onRefresh = (): void => {
    if (loading) return
    void useTodayStore.getState().refresh()
  }

  const briefingRows = useMemo(() => meetingBriefings(assistantToday?.events ?? []), [assistantToday])
  const canRegenerateMeeting = !!assistantToday && assistantToday.aiAvailable && assistantToday.settings.llmEnabled
  const synced = syncedClock(lastSyncedAt)
  const headerError = headerErrorText(eventsError, dashboard.schedule.connected, assistantError)
  const openSettings = (): void => useSettingsStore.getState().open('integrations')
  const showInbox = inboxVisible(inbox)
  // 내 Jira 작업·다음 배포 카드에 행으로 보이는 이슈. 이 담당 요청만 [확인] 으로 끝낸다
  const trackedKeys = useMemo(
    () => new Set([...dashboard.jira.rows, ...(dashboard.release?.rows ?? [])].map((r) => r.key)),
    [dashboard]
  )
  const rows = gridRows(showInbox)

  return (
    <div className="@container mx-auto w-full max-w-6xl">
      <div className="grid grid-cols-1 gap-4 @min-[1000px]:grid-cols-[minmax(0,18.5rem)_minmax(0,1fr)_minmax(0,1fr)]">
        {/* 헤더: 날짜·동기화 시각·새로고침, 헤드라인 1줄 */}
        <header className="col-span-full min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <p className="text-sm font-semibold text-gray-500 tabular-nums">{dateHeading(now)}</p>
            <div className="flex items-center gap-2 text-xs text-gray-400 tabular-nums">
              {synced ? <span>동기화 {synced}</span> : loading ? <span>불러오는 중…</span> : null}
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                aria-label="새로고침"
                title="일정·Jira·릴리스·받은 요청을 다시 받아요"
                className="rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <RefreshIcon size={14} className={loading ? 'animate-spin' : ''} />
              </button>
            </div>
          </div>
          <h2 data-testid="today-headline" className="mt-1 break-words text-xl font-semibold text-gray-900">
            {dashboard.headline}
          </h2>
          {headerError ? <p className="mt-1 break-words text-xs text-amber-700">{headerError}</p> : null}
        </header>


        <div className="min-w-0 @min-[1000px]:col-span-2 @min-[1000px]:col-start-2 @min-[1000px]:row-start-2">
          <ReleaseCard
            release={dashboard.release}
            onOpenIssue={(row) => openIssue(row.key)}
            onOpenRelease={() => void openRelease(dashboard.release)}
            unknownReason={releaseUnknownReason(dashboard)}
            holidays={holidays}
          />
        </div>

        {showInbox ? (
          <div className="min-w-0 @min-[1000px]:col-span-2 @min-[1000px]:col-start-2 @min-[1000px]:row-start-3">
            <RequestInboxCard
              snapshot={inbox}
              now={now}
              busyIds={inboxBusyIds}
              error={inboxError}
              onOpen={(id) => void useInboxStore.getState().open(id)}
              onToTodo={(id) => void toTodoFromInbox(id)}
              onDismiss={(id) => void useInboxStore.getState().dismiss(id)}
              onOpenSettings={openSettings}
              trackedKeys={trackedKeys}
            />
          </div>
        ) : null}

        <div className={`min-w-0 self-start @min-[1000px]:col-start-2 ${rows.work}`}>
          <JiraWorkCard
            jira={dashboard.jira}
            onOpenIssue={(row) => openIssue(row.key)}
            onOpenBoard={() => useNavigationStore.getState().openProjectsTab('tickets')}
            onOpenSettings={openSettings}
            errorText={boardError}
            onRetry={onRefresh}
            retrying={loading}
          />
        </div>

        <div className={`min-w-0 self-start @min-[1000px]:col-start-3 ${rows.work}`}>
          <TodoCard
            todos={dashboard.todos}
            onComplete={(id) => useTodoStore.getState().completeTodo(id)}
            tags={todoTags}
            onAdd={async (input) => {
              await useTodoStore.getState().createTodo(input)
            }}
            onOpenTodo={openTodo}
            onOpenTodos={() => useNavigationStore.getState().setView('todos')}
          />
        </div>

        {/* 넓은 창: Jira·할 일 행 아래에 오른쪽 2열 전체 폭 */}
        <div className={`min-w-0 @min-[1000px]:col-span-2 @min-[1000px]:col-start-2 ${rows.share}`}>
          <WorkShareCard
            share={share}
            onOpenIssue={openIssue}
            onOpenTodo={openTodo}
            onOpenNote={openNote}
            onCopy={(text) => void copyShareText(text)}
          />
        </div>

        {/* 넓은 창: 일정 열을 sticky 로 두어 오른쪽 카드가 길어도 아래에 빈 칸이 남지 않게 보인다.
            창보다 길면 열 안에서 스크롤한다 */}
        <div className={`min-w-0 self-start @min-[1000px]:sticky @min-[1000px]:top-4 @min-[1000px]:col-start-1 ${rows.span} @min-[1000px]:row-start-2 @min-[1000px]:max-h-[calc(100vh-7.5rem)] @min-[1000px]:overflow-y-auto @min-[1000px]:rounded-lg`}>
          <ScheduleCard
            schedule={dashboard.schedule}
            now={now}
            briefings={briefingRows}
            regeneratingIds={regeneratingIds}
            canRegenerate={canRegenerateMeeting}
            onRegenerate={(eventId) => void useAssistantStore.getState().regenerateMeetingBriefing(eventId)}
            forceOpenEventId={forceOpenEventId}
            onOpenCalendar={() => useNavigationStore.getState().setView('calendar')}
            onOpenSettings={openSettings}
          />
        </div>

        {/* 중요 메모. 0건이면 그리지 않는다 */}
        <div className="col-span-full min-w-0">
          <HomeMemos />
        </div>
      </div>
    </div>
  )
}
