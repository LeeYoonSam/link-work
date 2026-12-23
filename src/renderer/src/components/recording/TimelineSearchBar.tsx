import type { RefObject } from 'react'
import type { MeetingSpeaker } from '../../types'
import { isCommitEnter } from '../../utils/imeEnter'
import { ChevronDownIcon, ChevronUpIcon, IconButton, SearchIcon, XIcon } from '../ui'

/** 고른 화자. undefined 면 모든 화자, null 이면 미지정 화자 */
export type SpeakerFilter = number | null | undefined

interface Props {
  inputRef: RefObject<HTMLInputElement | null>
  query: string
  onQueryChange: (query: string) => void
  searching: boolean
  speakerCounts: Array<{ speakerId: number | null; count: number }>
  speakerMap: Map<number, MeetingSpeaker>
  speakerFilter: SpeakerFilter
  onSpeakerFilter: (filter: SpeakerFilter) => void
  /** 지금 보는 결과 순번(0부터). 결과가 없으면 -1 */
  focusIndex: number
  hitCount: number
  onMove: (step: 1 | -1) => void
  showAll: boolean
  onShowAll: (showAll: boolean) => void
}

const UNASSIGNED_COLOR = '#9CA3AF'

const chipClass = (active: boolean): string =>
  `flex items-center gap-1 px-2 py-0.5 text-[11px] rounded-full border transition-colors ${
    active
      ? 'bg-blue-50 border-blue-200 text-blue-600 font-medium'
      : 'bg-white border-gray-200 text-gray-500 hover:bg-gray-50'
  }`

// 타임라인 발언 검색 줄. 스크롤해도 위에 붙어 있다(-top-4·-mx-5 는 상세 탭 콘텐츠의 안쪽 여백을 덮는 값)
export default function TimelineSearchBar({
  inputRef,
  query,
  onQueryChange,
  searching,
  speakerCounts,
  speakerMap,
  speakerFilter,
  onSpeakerFilter,
  focusIndex,
  hitCount,
  onMove,
  showAll,
  onShowAll
}: Props): React.ReactNode {
  const total = speakerCounts.reduce((sum, c) => sum + c.count, 0)
  // 고른 화자의 결과가 0건이 되어도 칩을 남겨, 걸러져 있다는 것이 보이게 한다
  const chips =
    speakerFilter === undefined || speakerCounts.some((c) => c.speakerId === speakerFilter)
      ? speakerCounts
      : [...speakerCounts, { speakerId: speakerFilter, count: 0 }]

  return (
    <div className="sticky -top-4 z-[15] -mx-5 px-5 py-2 bg-gray-50 space-y-2">
      <div className="flex items-center gap-1.5">
        <div className="relative flex-1 min-w-0">
          <SearchIcon
            size={14}
            className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none"
          />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (isCommitEnter(e)) {
                e.preventDefault()
                onMove(e.shiftKey ? -1 : 1)
              } else if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                if (query) onQueryChange('')
                else e.currentTarget.blur()
              }
            }}
            placeholder="기억나는 말로 발언 찾기 (⌘F)"
            aria-label="발언 검색"
            className="w-full pl-8 pr-8 py-1.5 text-sm bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-200 focus:border-blue-400 transition-colors"
          />
          {query && (
            <button
              type="button"
              onClick={() => onQueryChange('')}
              title="검색어 지우기"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
            >
              <XIcon size={14} />
            </button>
          )}
        </div>
        {searching && (
          <>
            <span
              className="shrink-0 min-w-12 text-center text-xs text-gray-400 tabular-nums"
              aria-live="polite"
            >
              {hitCount > 0 ? `${focusIndex + 1} / ${hitCount}` : '0건'}
            </span>
            <IconButton title="이전 결과 (Shift+Enter)" onClick={() => onMove(-1)}>
              <ChevronUpIcon size={14} />
            </IconButton>
            <IconButton title="다음 결과 (Enter)" onClick={() => onMove(1)}>
              <ChevronDownIcon size={14} />
            </IconButton>
          </>
        )}
      </div>

      {searching && chips.length > 0 && (
        <div className="flex items-start gap-2">
          {/* 누가 말했는지: 화자별 결과 수. 누르면 그 화자의 발언만 본다 */}
          <div className="flex-1 flex flex-wrap gap-1" role="group" aria-label="말한 사람">
            <button
              type="button"
              onClick={() => onSpeakerFilter(undefined)}
              aria-pressed={speakerFilter === undefined}
              className={chipClass(speakerFilter === undefined)}
            >
              모두 {total}
            </button>
            {chips.map(({ speakerId, count }) => {
              const spk = speakerId == null ? undefined : speakerMap.get(speakerId)
              const active = speakerFilter === speakerId
              return (
                <button
                  key={speakerId ?? 'none'}
                  type="button"
                  onClick={() => onSpeakerFilter(active ? undefined : speakerId)}
                  aria-pressed={active}
                  className={chipClass(active)}
                >
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: spk?.color ?? UNASSIGNED_COLOR }}
                  />
                  {spk ? (spk.display_name ?? spk.label) : '미지정'} {count}
                </button>
              )
            })}
          </div>
          <div className="shrink-0 flex gap-1" role="group" aria-label="보기">
            {[false, true].map((all) => (
              <button
                key={String(all)}
                type="button"
                onClick={() => onShowAll(all)}
                aria-pressed={showAll === all}
                className={chipClass(showAll === all)}
              >
                {all ? '전체 대화' : '찾은 발언만'}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
