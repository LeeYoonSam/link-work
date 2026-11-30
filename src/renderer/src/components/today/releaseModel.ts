// 오늘 대시보드의 "다음 배포" 순수 모델.
// React·스토어·window 를 쓰지 않는다. 오늘 날짜(YYYY-MM-DD)는 호출부가 넘긴다.
// 규칙의 근거는 docs/RELEASE_NOTES.md "오늘 화면의 다음 배포 판정" 절이다.
// 거짓 경보 방어가 최우선이다 — 캘린더 일정과 Jira 릴리스가 연결되지 않으면 위험을 말하지 않는다.
import type {
  CalendarEvent,
  JiraBoardIssue,
  JiraBoardSnapshot,
  JiraStatusCategory,
  ReleaseNoteSummary
} from '../../types'
import { compareIssueKeys, isOverdue, isReviewStatus, isRevealable } from '../project/boardModel'

// ─── 캘린더 일정 분류 ─────────────────────────────────────────

export interface ReleaseCalendarEvent {
  kind: 'release' | 'qa'
  title: string
  /** 제목에서 읽은 x.y.z. 없으면 null */
  version: string | null
  /** YYYY-MM-DD */
  start: string
  /** 포함 종료일 YYYY-MM-DD. Google 종일 일정의 end.date 는 배타적이라 하루 뺀다 */
  endInclusive: string
}

const RELEASE_TITLE_RE = /^app\s*release\b/i
// '[QA]' 만 있거나 release·버전이 함께 든 제목만 배포 QA 다. '[QA] 블프 본 이벤트' 같은 행사 QA 는 배포 QA 가 아니다
const QA_TITLE_RE = /^\[qa\]\s*(?:$|.*(?:release|\d+\.\d+\.\d+))/i
const TRAIN_TITLE_RE = /release\s*train/i
const TITLE_VERSION_RE = /v?(\d+\.\d+\.\d+)/i
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * 종일 일정만 본다. 'App Release(v4.177.0)' → release, '[QA] Release Train' → qa. '[QA] 블프 본 이벤트' 는 둘 다 아니다(행사).
 * 시간 있는 회의(예: 'Release Train 회고')는 배포 일정이 아니다.
 */
export function classifyReleaseEvent(e: CalendarEvent): ReleaseCalendarEvent | null {
  if (!e.allDay) return null
  const start = e.start.slice(0, 10)
  if (!DATE_RE.test(start)) return null
  const title = (e.summary ?? '').trim()
  let kind: ReleaseCalendarEvent['kind'] | null = null
  if (RELEASE_TITLE_RE.test(title)) kind = 'release'
  else if (QA_TITLE_RE.test(title) || TRAIN_TITLE_RE.test(title)) kind = 'qa'
  if (!kind) return null
  const endRaw = (e.end ?? '').slice(0, 10)
  const endInclusive = DATE_RE.test(endRaw) ? shiftDay(endRaw, -1) : start
  const m = kind === 'release' ? TITLE_VERSION_RE.exec(title) : null
  return {
    kind,
    title,
    version: m ? m[1] : null,
    start,
    endInclusive: endInclusive < start ? start : endInclusive
  }
}

/** 'v4.177.0'·'4.177.0' → '4.177.0'. 접미사가 붙은 이름('4.177.0-alpha02')·그 밖의 형식은 null */
export function normalizeVersion(name: string): string | null {
  const m = /^v?(\d+\.\d+\.\d+)$/i.exec((name ?? '').trim())
  return m ? m[1] : null
}

// ─── 날짜 도우미 ─────────────────────────────────────────────

/** 'YYYY-MM-DD' 에 n 일을 더한 날짜 */
export function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10)
}

/** to − from 일수. 둘 다 'YYYY-MM-DD' */
function dayDiff(from: string, to: string): number {
  const ms = (s: string): number => {
    const [y, m, d] = s.split('-').map(Number)
    return Date.UTC(y, m - 1, d)
  }
  return Math.round((ms(to) - ms(from)) / 86_400_000)
}

// ─── 다음 배포 ─────────────────────────────────────────────

export interface JiraRow {
  key: string
  summary: string
  status: string
  statusCategory: JiraStatusCategory
  /** 진행 중 카테고리이면서 리뷰·QA 계열 상태명 */
  review: boolean
  duedate: string | null
  overdue: boolean
  dueToday: boolean
  /** 화면 위 신호에 올라간 이슈. 카드에서는 강조 표식만 한다 */
  signaled: boolean
  /** 프로젝트 화면 트리에서 보여 줄 수 있는가(boardModel.isRevealable) */
  revealable: boolean
}

export interface ReleaseMine {
  total: number
  done: number
  review: number
  progress: number
  todo: number
}

export interface NextRelease {
  version: string | null
  /** YYYY-MM-DD */
  date: string
  dDay: number
  /** Jira 릴리스와 매칭됨 */
  linked: boolean
  noteId: number | null
  jiraVersionId: string | null
  /** QA 포함 구간. 없으면 null */
  qaStart: string | null
  qaEnd: string | null
  phase: 'dev' | 'qa' | 'release_day'
  /** note.item_count. 미연결이면 null */
  totalCount: number | null
  /**
   * 내 작업을 셀 수 있었는가. Jira 스냅샷이 있고 내 계정 id 를 알 때만 true.
   * false 면 mine 은 0 이지만 "내 작업이 없다"는 뜻이 아니다. 위험(release_risk)도 만들지 않는다.
   * 계약 뒤에 추가한 필드라 선택이지만 resolveNextRelease 는 늘 채운다. 없으면 아는 것으로 본다.
   */
  mineKnown?: boolean
  mine: ReleaseMine
  /** 위험 행 전부 + 나머지 상한 RELEASE_ROW_LIMIT. 완료는 넣지 않는다 */
  rows: JiraRow[]
  moreCount: number
  /**
   * 릴리스 트레인 타임라인. 오늘 기준 이전 배포 1개와 다음 배포 1개를 버전별 레인으로 둔다.
   * 배포일에 다음 버전 QA 가 시작되는 겹침을 한눈에 보이려는 데이터다. 계약 뒤에 추가해 선택이다
   */
  train?: ReleaseTrain
}

/** 타임라인의 버전 한 줄. QA 는 그 배포에 묶인 QA 일정들을 합친 구간이다 */
export interface TrainLane {
  version: string | null
  /** 배포일 YYYY-MM-DD */
  date: string
  qaStart: string | null
  qaEnd: string | null
  /** 카드의 다음 배포 레인 */
  isNext: boolean
}

/** 타임라인의 행사 한 건. 배포 일정이 있는 캘린더(Tech 등)의 배포·QA 트레인이 아닌 종일 일정이다 */
export interface TrainEvent {
  id: string
  title: string
  /** YYYY-MM-DD */
  start: string
  /** 포함 종료일 YYYY-MM-DD */
  end: string
}

export interface ReleaseTrain {
  /** 타임라인 첫날·마지막 날(포함) YYYY-MM-DD */
  from: string
  to: string
  lanes: TrainLane[]
  /** 범위에 걸친 행사. 시작일 순, 상한 TRAIN_EVENT_LIMIT. 옛 스냅샷에는 없다 */
  events?: TrainEvent[]
  /**
   * 오늘 일어나는 일. 레인에 없는 뒤 버전(배포일에 시작한 다음 버전 QA 등)까지 센다.
   * 레인은 둘로 줄여도 겹침은 '오늘' 줄 글로 알리려는 값이다. 옛 스냅샷에는 없다
   */
  today?: TrainTodayItem[]
}

export interface ReleaseModelInput {
  /** 오늘 YYYY-MM-DD(로컬) */
  today: string
  events: CalendarEvent[]
  notes: ReleaseNoteSummary[]
  snapshot: JiraBoardSnapshot | null
}

export const RELEASE_ROW_LIMIT = 3
/** QA 일정이 배포일보다 이만큼 앞에서 끝나도 그 배포의 QA 로 본다 */
const QA_GAP_DAYS = 4
/** 타임라인 행사 상한 */
export const TRAIN_EVENT_LIMIT = 6
/** 타임라인 최소 일수 */
const TRAIN_MIN_DAYS = 7
/** 타임라인은 오늘보다 이만큼 앞에서까지 시작한다(이전 배포를 맥락으로 보인다) */
const TRAIN_LOOKBACK_DAYS = 7

const emptyMine = (): ReleaseMine => ({ total: 0, done: 0, review: 0, progress: 0, todo: 0 })

/** 날짜가 있고 보관되지 않았으며 정식 버전 이름(x.y.z)을 가진 릴리스만 다음 배포 후보다 */
function noteCandidates(notes: ReleaseNoteSummary[], today: string): ReleaseNoteSummary[] {
  return notes
    .filter(
      (n) =>
        !!n.release_date &&
        n.release_date.slice(0, 10) >= today &&
        !(n.archived ?? 0) &&
        normalizeVersion(n.version_name) !== null
    )
    .sort(
      (a, b) =>
        a.release_date!.slice(0, 10).localeCompare(b.release_date!.slice(0, 10)) ||
        a.version_name.localeCompare(b.version_name, undefined, { numeric: true })
    )
}

/** 캘린더 배포 일정에 맞는 Jira 릴리스. 버전 일치가 먼저, 날짜 일치가 다음이다 */
function matchNote(
  cal: ReleaseCalendarEvent,
  notes: ReleaseNoteSummary[],
  candidates: ReleaseNoteSummary[]
): ReleaseNoteSummary | null {
  if (cal.version) {
    const byVersion = notes.find((n) => !(n.archived ?? 0) && normalizeVersion(n.version_name) === cal.version)
    if (byVersion) return byVersion
  }
  return candidates.find((n) => n.release_date!.slice(0, 10) === cal.start) ?? null
}

/** 오늘 전 날짜의 정식 버전 릴리스(보관 제외). 날짜 오름차순 */
function pastNotes(notes: ReleaseNoteSummary[], today: string): ReleaseNoteSummary[] {
  return notes
    .filter((n) => !!n.release_date && n.release_date.slice(0, 10) < today && !(n.archived ?? 0) && normalizeVersion(n.version_name) !== null)
    .sort((a, b) => a.release_date!.slice(0, 10).localeCompare(b.release_date!.slice(0, 10)))
}

/** 지난 캘린더 배포에 맞는 Jira 릴리스. 버전 일치가 먼저, 같은 날짜가 다음이다 */
function matchPastNote(cal: ReleaseCalendarEvent, notes: ReleaseNoteSummary[]): ReleaseNoteSummary | null {
  const live = notes.filter((n) => !(n.archived ?? 0) && normalizeVersion(n.version_name) !== null)
  if (cal.version) {
    const byVersion = live.find((n) => normalizeVersion(n.version_name) === cal.version)
    if (byVersion) return byVersion
  }
  return live.find((n) => n.release_date?.slice(0, 10) === cal.start) ?? null
}

/** 스냅샷에서 그 릴리스에 묶인 이슈(fixVersion id 또는 정규화한 이름 일치). 에픽은 뺀다 */
export function issuesInRelease(
  issues: JiraBoardIssue[],
  version: string | null,
  jiraVersionId: string | null
): JiraBoardIssue[] {
  if (!version && !jiraVersionId) return []
  return issues.filter(
    (i) =>
      i.level !== 'epic' &&
      (i.fixVersions ?? []).some(
        (v) => (jiraVersionId !== null && v.id === jiraVersionId) || (version !== null && normalizeVersion(v.name) === version)
      )
  )
}

/** Jira 이슈 → 카드 행. signaled 는 호출부가 신호를 만든 뒤 다시 정한다 */
export function toJiraRow(issue: JiraBoardIssue, issues: JiraBoardIssue[], today: string): JiraRow {
  const done = issue.statusCategory === 'done'
  return {
    key: issue.key,
    summary: issue.summary,
    status: issue.status,
    statusCategory: issue.statusCategory,
    review: issue.statusCategory === 'indeterminate' && isReviewStatus(issue.status),
    duedate: issue.duedate,
    overdue: isOverdue(issue, today),
    dueToday: !done && issue.duedate === today,
    signaled: false,
    revealable: isRevealable(issues, issue.key)
  }
}

/**
 * 배포에 포함된 내 이슈가 위험한가.
 * - QA 가 시작돼 배포일 전까지인데 아직 할 일이거나 리뷰가 아닌 진행 중
 * - 배포 D-1·D-day 인데 완료가 아님
 */
function isReleaseRiskIssue(
  issue: Pick<JiraBoardIssue, 'statusCategory' | 'status'>,
  r: Pick<NextRelease, 'qaStart' | 'date' | 'dDay'>,
  today: string
): boolean {
  if (issue.statusCategory === 'done') return false
  const inQa = r.qaStart !== null && r.qaStart <= today && today <= r.date
  const notReady = issue.statusCategory === 'new' || !isReviewStatus(issue.status)
  if (inQa && notReady) return true
  return r.dDay >= 0 && r.dDay <= 1
}

const ROW_ORDER = (row: JiraRow): number =>
  row.statusCategory === 'indeterminate' ? (row.review ? 1 : 0) : row.statusCategory === 'new' ? 2 : 3

/**
 * QA 일정을 배포에 묶는다. QA 는 끝난 날 이후 가장 가까운 배포(같은 날 포함)의 것이다.
 * 배포일에 다음 버전 QA 가 시작되는 트레인(12/3 배포 + QA 12/3~12/7 → 12/8 배포)을 앞 배포에 붙이지 않으려는 규칙이다.
 * 끝난 날과 배포일 사이가 QA_GAP_DAYS 를 넘으면 어느 배포에도 묶지 않는다. 한 배포에 QA 가 여럿이면 처음~끝으로 합친다.
 * releases 는 시작일 오름차순이다. 돌려주는 키는 배포일이다.
 */
function assignQa(
  releases: ReleaseCalendarEvent[],
  qas: ReleaseCalendarEvent[]
): Map<string, { start: string; end: string }> {
  const out = new Map<string, { start: string; end: string }>()
  for (const qa of qas) {
    const target = releases.find((r) => r.start >= qa.endInclusive)
    if (!target || dayDiff(qa.endInclusive, target.start) > QA_GAP_DAYS) continue
    const cur = out.get(target.start)
    out.set(
      target.start,
      cur
        ? { start: qa.start < cur.start ? qa.start : cur.start, end: qa.endInclusive > cur.end ? qa.endInclusive : cur.end }
        : { start: qa.start, end: qa.endInclusive }
    )
  }
  return out
}

/** 같은 날 배포 일정이 둘이면 버전이 적힌 쪽 하나만 남긴다. 시작일 오름차순 */
function dedupeReleases(list: ReleaseCalendarEvent[]): ReleaseCalendarEvent[] {
  const sorted = [...list].sort((a, b) => a.start.localeCompare(b.start) || (a.version ? 0 : 1) - (b.version ? 0 : 1))
  return sorted.filter((e, i) => i === 0 || sorted[i - 1].start !== e.start)
}

/**
 * 타임라인에 올릴 행사. 배포 일정이 온 캘린더(Tech 등)의 종일 일정 중 배포·QA 트레인이 아닌 것이다.
 * 개인 캘린더의 휴가·기념일이 섞이지 않게 캘린더로 거른다. 배포 일정이 없으면 행사도 없다
 */
export function trainEvents(events: CalendarEvent[]): TrainEvent[] {
  const releaseCals = new Set(
    events.filter((e) => classifyReleaseEvent(e)?.kind === 'release').map((e) => e.calendarId ?? 'primary')
  )
  if (releaseCals.size === 0) return []
  const out: TrainEvent[] = []
  for (const e of events) {
    if (!e.allDay || classifyReleaseEvent(e)) continue
    if (!releaseCals.has(e.calendarId ?? 'primary')) continue
    const start = e.start.slice(0, 10)
    if (!DATE_RE.test(start)) continue
    const endRaw = (e.end ?? '').slice(0, 10)
    const endIncl = DATE_RE.test(endRaw) ? shiftDay(endRaw, -1) : start
    const title = (e.summary ?? '').trim()
    if (!title) continue
    out.push({ id: e.id, title, start, end: endIncl < start ? start : endIncl })
  }
  return out.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end) || a.title.localeCompare(b.title))
}

/**
 * 타임라인을 만든다. 레인은 이전 배포(있으면)와 다음 배포 둘뿐이다 — 여러 버전을 한꺼번에 그리면 구분이 어렵다.
 * 범위는 이전 배포일·다음 배포 QA 시작·오늘 중 이른 날(최대 7일 전)부터 다음 배포 다음 날까지, 최소 TRAIN_MIN_DAYS 일이다.
 * upcoming 은 오늘 이후 배포(첫 번째가 다음 배포)이고, '오늘' 줄은 이것 전부로 센다
 */
function buildTrain(upcoming: TrainLane[], prev: TrainLane | null, events: TrainEvent[], today: string): ReleaseTrain {
  const next = upcoming[0]
  const firsts = [today, prev?.date ?? today, next.qaStart ?? today].sort()
  const floor = shiftDay(today, -TRAIN_LOOKBACK_DAYS)
  const from = firsts[0] < floor ? floor : firsts[0]
  const end = shiftDay(next.date > today ? next.date : today, 1)
  const minTo = shiftDay(from, TRAIN_MIN_DAYS - 1)
  const to = end > minTo ? end : minTo
  const lanes = prev && prev.date >= from ? [prev, next] : [next]
  const shown = events.filter((e) => e.end >= from && e.start <= to).slice(0, TRAIN_EVENT_LIMIT)
  return { from, to, lanes, events: shown, today: computeToday(prev ? [prev, ...upcoming] : upcoming, events, today) }
}

export type TrainTodayKind = 'release' | 'qa_start' | 'qa_end' | 'qa' | 'event'

export interface TrainTodayItem {
  /** 배포 레인의 버전. 행사면 null */
  version: string | null
  /** 배포 레인의 배포일. 행사면 행사 시작일 */
  date: string
  kind: TrainTodayKind
  /** 행사 제목. 배포 레인이면 없다 */
  title?: string
}

/** 오늘 일어나는 일. 모델이 센 train.today 가 있으면 그것(레인 밖 버전 포함), 없으면 레인·행사로 센다 */
export function trainToday(train: ReleaseTrain | undefined, today: string): TrainTodayItem[] {
  if (!train) return []
  return train.today ?? computeToday(train.lanes, train.events ?? [], today)
}

/** 배포 → QA 시작 → QA 마지막 날 → QA 중 → 행사 순 */
function computeToday(lanes: TrainLane[], events: TrainEvent[], today: string): TrainTodayItem[] {
  const order: Record<TrainTodayKind, number> = { release: 0, qa_start: 1, qa_end: 2, qa: 3, event: 4 }
  const out: TrainTodayItem[] = []
  for (const l of lanes) {
    if (l.date === today) out.push({ version: l.version, date: l.date, kind: 'release' })
    if (l.qaStart && l.qaEnd && l.qaStart <= today && today <= l.qaEnd) {
      const kind: TrainTodayKind = l.qaStart === today ? 'qa_start' : l.qaEnd === today ? 'qa_end' : 'qa'
      out.push({ version: l.version, date: l.date, kind })
    }
  }
  for (const e of events) {
    if (e.start <= today && today <= e.end) out.push({ version: null, date: e.start, kind: 'event', title: e.title })
  }
  return out.sort((a, b) => order[a.kind] - order[b.kind])
}

/**
 * 다음 배포를 정한다.
 * (a) 오늘 이후 가장 가까운 캘린더 배포 일정 (b) 오늘 이후 가장 가까운 정식 버전 Jira 릴리스.
 * released 플래그는 보지 않는다(날짜가 미래인데 released=1 인 릴리스가 있다).
 * 캘린더가 있으면 그것이 기준이고 Jira 릴리스는 버전 → 날짜 순으로 매칭한다. 둘 다 실패면 linked:false.
 * 캘린더가 없으면 Jira 릴리스 단독(QA 정보 없음). 둘 다 없으면 null.
 */
export function resolveNextRelease(input: ReleaseModelInput): NextRelease | null {
  const { today, events, notes, snapshot } = input
  const classified = events.map(classifyReleaseEvent).filter((e): e is ReleaseCalendarEvent => e !== null)
  // QA 를 묶을 때는 지난 배포도 본다. 지난 배포의 QA 가 다음 배포에 붙지 않게 한다
  const allReleases = dedupeReleases(classified.filter((e) => e.kind === 'release'))
  const qaByRelease = assignQa(
    allReleases,
    classified.filter((e) => e.kind === 'qa')
  )
  const calReleases = allReleases.filter((e) => e.start >= today)
  const candidates = noteCandidates(notes, today)
  const cal = calReleases[0] ?? null

  let base: Pick<NextRelease, 'version' | 'date' | 'linked' | 'qaStart' | 'qaEnd'>
  let note: ReleaseNoteSummary | null
  let lanes: TrainLane[]
  let prev: TrainLane | null = null
  if (cal) {
    note = matchNote(cal, notes, candidates)
    const qa = qaByRelease.get(cal.start)
    base = {
      version: note ? normalizeVersion(note.version_name) : cal.version,
      date: cal.start,
      linked: note !== null,
      qaStart: qa?.start ?? null,
      qaEnd: qa?.end ?? null
    }
    lanes = calReleases.map((e, i) => {
      const n = i === 0 ? note : matchNote(e, notes, candidates)
      const q = qaByRelease.get(e.start)
      return {
        version: n ? normalizeVersion(n.version_name) : e.version,
        date: e.start,
        qaStart: q?.start ?? null,
        qaEnd: q?.end ?? null,
        isNext: i === 0
      }
    })
    const p = allReleases.filter((e) => e.start < today).pop()
    if (p) {
      const pq = qaByRelease.get(p.start)
      const pn = matchPastNote(p, notes)
      prev = {
        version: pn ? normalizeVersion(pn.version_name) : p.version,
        date: p.start,
        qaStart: pq?.start ?? null,
        qaEnd: pq?.end ?? null,
        isNext: false
      }
    }
  } else {
    note = candidates[0] ?? null
    if (!note) return null
    base = {
      version: normalizeVersion(note.version_name),
      date: note.release_date!.slice(0, 10),
      linked: true,
      qaStart: null,
      qaEnd: null
    }
    lanes = candidates.map((n, i) => ({
      version: normalizeVersion(n.version_name),
      date: n.release_date!.slice(0, 10),
      qaStart: null,
      qaEnd: null,
      isNext: i === 0
    }))
    const p = pastNotes(notes, today).pop()
    if (p) prev = { version: normalizeVersion(p.version_name), date: p.release_date!.slice(0, 10), qaStart: null, qaEnd: null, isNext: false }
  }

  const dDay = dayDiff(today, base.date)
  const phase: NextRelease['phase'] =
    dDay === 0 ? 'release_day' : base.qaStart !== null && base.qaStart <= today ? 'qa' : 'dev'
  const jiraVersionId = note?.jira_version_id ?? null
  const release: NextRelease = {
    ...base,
    dDay,
    noteId: note?.id ?? null,
    jiraVersionId,
    phase,
    totalCount: note ? note.item_count : null,
    mineKnown: !!snapshot && !!snapshot.myAccountId,
    mine: emptyMine(),
    rows: [],
    moreCount: 0,
    train: buildTrain(lanes, prev, trainEvents(events), today)
  }

  // 포함 이슈는 Jira 릴리스와 연결됐을 때만 센다. 내 계정을 모르면 "내 작업"이 없다
  const my = snapshot?.myAccountId ?? null
  if (!release.linked || !snapshot || !my) return release
  const issues = snapshot.issues
  const mineIssues = issuesInRelease(issues, release.version, jiraVersionId).filter(
    (i) => i.assigneeAccountId === my
  )
  const mine = emptyMine()
  const risk: JiraRow[] = []
  const rest: JiraRow[] = []
  for (const i of mineIssues) {
    mine.total += 1
    const row = toJiraRow(i, issues, today)
    if (i.statusCategory === 'done') mine.done += 1
    else if (i.statusCategory === 'indeterminate') {
      if (row.review) mine.review += 1
      else mine.progress += 1
    } else mine.todo += 1
    if (i.statusCategory === 'done') continue
    if (isReleaseRiskIssue(i, release, today)) {
      row.signaled = true
      risk.push(row)
    } else rest.push(row)
  }
  const byOrder = (a: JiraRow, b: JiraRow): number => ROW_ORDER(a) - ROW_ORDER(b) || compareIssueKeys(a.key, b.key)
  risk.sort(byOrder)
  rest.sort(byOrder)
  release.mine = mine
  release.rows = [...risk, ...rest.slice(0, RELEASE_ROW_LIMIT)]
  release.moreCount = Math.max(0, rest.length - RELEASE_ROW_LIMIT)
  return release
}

/** 위험 행 키. 위험 행은 상한과 무관하게 rows 에 모두 들어 있다. 미연결이면 늘 빈 배열 */
export function releaseRiskKeys(r: NextRelease | null, today: string): string[] {
  if (!r || !r.linked || r.mineKnown === false) return []
  return r.rows.filter((row) => isReleaseRiskIssue(row, r, today)).map((row) => row.key)
}
