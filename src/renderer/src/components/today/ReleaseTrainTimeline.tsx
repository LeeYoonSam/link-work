// 다음 배포 카드의 릴리스 트레인 타임라인 (docs/ASSISTANT.md §11.3, docs/RELEASE_NOTES.md §8.4).
// 버전마다 한 줄(레인)을 두고 QA 구간 막대와 배포 표식을 날짜 칸에 그린다. 오늘 칸은 모든 레인을 세로로 가로지른다.
// 배포일에 다음 버전 QA 가 시작되는 겹침을, 레인과 위의 '오늘' 줄로 한눈에 보이려는 화면이다.
// 버전 레인 아래 '일정' 줄에는 배포 일정이 있는 캘린더(Tech 등)의 행사(예: 블프 이벤트 QA)를 그린다.
// 판정(어느 QA 가 어느 배포의 것인지)은 releaseModel 이 한다. 여기서는 그리기만 한다.
import type { ReleaseTrain, TrainEvent, TrainLane, TrainTodayKind } from './releaseModel'
import { shiftDay, trainToday } from './releaseModel'

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토']

function parts(day: string): { m: number; d: number; wd: number } {
  const [y, m, d] = day.split('-').map(Number)
  return { m, d, wd: new Date(y, m - 1, d).getDay() }
}

const md = (day: string): string => {
  const p = parts(day)
  return `${p.m}/${p.d}`
}

/** from~to(포함) 날짜 목록 */
export function trainDays(train: Pick<ReleaseTrain, 'from' | 'to'>): string[] {
  const out: string[] = []
  for (let d = train.from; d <= train.to && out.length < 60; d = shiftDay(d, 1)) out.push(d)
  return out
}

/** 레인의 QA 막대 칸(1부터, 포함). 범위 밖이면 null */
export function qaSpan(lane: TrainLane, train: Pick<ReleaseTrain, 'from' | 'to'>): { start: number; end: number } | null {
  if (!lane.qaStart || !lane.qaEnd) return null
  return span(lane.qaStart, lane.qaEnd, train)
}

const versionText = (v: string | null): string => v ?? '버전 미정'

/** 행사 줄 상한. 넘치는 행사는 낭독용 목록에만 남는다 */
const EVENT_ROW_LIMIT = 2

/** 범위 안 칸(1부터, 포함). 범위 밖이면 null */
function span(start: string, end: string, train: Pick<ReleaseTrain, 'from' | 'to'>): { start: number; end: number } | null {
  if (end < train.from || start > train.to) return null
  const days = trainDays(train)
  const s = start < train.from ? train.from : start
  const e = end > train.to ? train.to : end
  return { start: days.indexOf(s) + 1, end: days.indexOf(e) + 1 }
}

/** 겹치지 않는 행사끼리 한 줄에 담는다(앞에서부터 들어갈 수 있는 첫 줄). 줄 상한을 넘는 행사는 뺀다 */
export function packEvents(events: TrainEvent[], limit = EVENT_ROW_LIMIT): TrainEvent[][] {
  const rows: TrainEvent[][] = []
  for (const e of events) {
    const row = rows.find((r) => r[r.length - 1].end < e.start)
    if (row) row.push(e)
    else if (rows.length < limit) rows.push([e])
  }
  return rows
}

const eventText = (e: TrainEvent): string => `${e.title} ${md(e.start)}${e.end !== e.start ? `~${md(e.end)}` : ''}`

const TODAY_TEXT: Record<TrainTodayKind, string> = {
  release: '배포',
  qa_start: 'QA 시작',
  qa_end: 'QA 마지막 날',
  qa: 'QA 중',
  event: ''
}

/** 레인 한 줄의 읽을 거리. 화면 낭독용 목록과 툴팁에 쓴다 */
export function laneText(lane: TrainLane): string {
  const qa = lane.qaStart ? `QA ${md(lane.qaStart)}${lane.qaEnd && lane.qaEnd !== lane.qaStart ? `~${md(lane.qaEnd)}` : ''}` : 'QA 일정 없음'
  const p = parts(lane.date)
  return `${versionText(lane.version)}: ${qa}, 배포 ${p.m}/${p.d}(${WEEKDAYS[p.wd]})`
}

/** '오늘' 줄. 오늘 레인들에서 일어나는 일을 버전과 함께 나열한다. 없으면 그리지 않는다 */
function TodayLine({ train, today }: { train: ReleaseTrain; today: string }): React.ReactNode {
  const items = trainToday(train, today)
  if (items.length === 0) return null
  return (
    <p data-testid="train-today" className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-4 pb-2 text-xs">
      <span className="rounded bg-blue-600 px-1.5 py-0.5 font-semibold text-white">오늘</span>
      {items.map((t, i) => (
        <span key={`${t.date}-${t.kind}-${t.title ?? ''}`} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          {i > 0 ? (
            <span aria-hidden className="text-gray-300">
              ·
            </span>
          ) : null}
          {t.kind === 'event' ? (
            <span className="font-medium text-teal-700">{t.title}</span>
          ) : (
            <>
              <span className="font-mono font-semibold text-gray-900">{versionText(t.version)}</span>
              <span className={t.kind === 'release' ? 'font-semibold text-blue-700' : 'font-semibold text-amber-700'}>
                {TODAY_TEXT[t.kind]}
              </span>
            </>
          )}
        </span>
      ))}
    </p>
  )
}

export default function ReleaseTrainTimeline({ train, today }: { train: ReleaseTrain; today: string }): React.ReactNode {
  const days = trainDays(train)
  const todayCol = days.indexOf(today) + 1
  const cols = `5.25rem repeat(${days.length}, minmax(0, 1fr))`
  const laneRow = (i: number): number => i + 2
  const eventRows = packEvents(train.events ?? [])
  const rowCount = train.lanes.length + eventRows.length
  return (
    <div data-testid="release-train">
      <TodayLine train={train} today={today} />
      <ul className="sr-only" aria-label="릴리스 트레인">
        {train.lanes.map((l) => (
          <li key={l.date}>
            {l.isNext ? '다음 배포 ' : l.date < today ? '지난 배포 ' : ''}
            {laneText(l)}
          </li>
        ))}
        {(train.events ?? []).map((e) => (
          <li key={e.id}>일정 {eventText(e)}</li>
        ))}
      </ul>
      {/* @container: 카드가 좁으면(칸이 '배포' 두 글자보다 좁으면) 배포 표식을 ◆ 로 줄인다 */}
      <div aria-hidden className="@container px-4 pb-3">
        <div className="grid items-center gap-y-1.5" style={{ gridTemplateColumns: cols }}>
          {/* 오늘 칸: 머리부터 마지막 레인까지 세로로 가로지른다 */}
          {todayCol > 0 ? (
            <div
              data-today-col={todayCol}
              className="self-stretch rounded-md bg-blue-50 ring-1 ring-blue-200 ring-inset"
              style={{ gridColumn: todayCol + 1, gridRow: `1 / span ${rowCount + 1}` }}
            />
          ) : null}

          {/* 날짜 머리. 첫 칸과 매월 1일은 월을 붙인다 */}
          {days.map((d, i) => {
            const p = parts(d)
            const isToday = d === today
            const weekend = p.wd === 0 || p.wd === 6
            return (
              <span
                key={d}
                className={`relative z-10 py-1 text-center text-[11px] leading-tight tabular-nums ${
                  isToday ? 'font-semibold text-blue-700' : weekend ? 'text-gray-300' : 'text-gray-400'
                }`}
                style={{ gridColumn: i + 2, gridRow: 1 }}
              >
                {i === 0 || p.d === 1 ? `${p.m}/${p.d}` : p.d}
                <span className="block text-[10px]">{isToday ? '오늘' : WEEKDAYS[p.wd]}</span>
              </span>
            )
          })}

          {train.lanes.map((lane, i) => {
            const span = qaSpan(lane, train)
            const relCol = days.indexOf(lane.date) + 1
            const qaPast = lane.qaEnd !== null && lane.qaEnd < today
            // 이전 배포 레인(이미 지난 배포)은 회색으로 낮춘다
            const past = !lane.isNext && lane.date < today
            return [
              <span
                key={`${lane.date}-label`}
                data-lane={lane.version ?? lane.date}
                data-next={lane.isNext ? 'true' : 'false'}
                title={laneText(lane)}
                className="relative z-10 min-w-0 pr-2 leading-tight"
                style={{ gridColumn: 1, gridRow: laneRow(i) }}
              >
                <span className={`block truncate font-mono text-xs ${lane.isNext ? 'font-semibold text-gray-900' : 'text-gray-400'}`}>
                  {versionText(lane.version)}
                </span>
                <span className={`block text-[10px] ${lane.isNext ? 'text-blue-700' : 'text-gray-400'}`}>
                  {lane.isNext ? '다음 배포' : past ? '지난 배포' : '그다음 배포'}
                </span>
              </span>,
              span ? (
                <span
                  key={`${lane.date}-qa`}
                  data-bar="qa"
                  className={`relative z-10 mx-0.5 h-5 truncate rounded px-1.5 text-[11px] leading-5 font-medium ${
                    qaPast ? 'bg-gray-100 text-gray-400' : lane.isNext ? 'bg-amber-200 text-amber-900' : 'bg-amber-100 text-amber-800'
                  }`}
                  style={{ gridColumn: `${span.start + 1} / ${span.end + 2}`, gridRow: laneRow(i) }}
                >
                  QA
                </span>
              ) : null,
              relCol > 0 ? (
                <span
                  key={`${lane.date}-rel`}
                  data-bar="release"
                  className={`relative z-10 mx-0.5 h-5 truncate rounded text-center text-[11px] leading-5 font-semibold ${
                    lane.isNext ? 'bg-blue-600 text-white' : past ? 'bg-gray-200 text-gray-500' : 'bg-blue-100 text-blue-700'
                  }`}
                  style={{ gridColumn: relCol + 1, gridRow: laneRow(i) }}
                >
                  <span className="hidden @min-[560px]:inline">배포</span>
                  <span className="@min-[560px]:hidden">◆</span>
                </span>
              ) : null
            ]
          })}

          {eventRows.map((row, ri) => [
            ri === 0 ? (
              <span
                key="events-label"
                className="relative z-10 truncate pr-2 text-xs text-gray-500"
                style={{ gridColumn: 1, gridRow: laneRow(train.lanes.length + ri) }}
              >
                일정
              </span>
            ) : null,
            ...row.map((e) => {
              const sp = span(e.start, e.end, train)
              if (!sp) return null
              return (
                <span
                  key={e.id}
                  data-bar="event"
                  title={eventText(e)}
                  className="relative z-10 mx-0.5 h-5 truncate rounded bg-teal-50 px-1.5 text-[11px] leading-5 font-medium text-teal-800 ring-1 ring-teal-200 ring-inset"
                  style={{ gridColumn: `${sp.start + 1} / ${sp.end + 2}`, gridRow: laneRow(train.lanes.length + ri) }}
                >
                  {e.title}
                </span>
              )
            })
          ])}
        </div>
      </div>
    </div>
  )
}
