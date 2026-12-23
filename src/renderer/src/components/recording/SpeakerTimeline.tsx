import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRecordingStore } from '../../stores/recordingStore'
import type { MeetingCut, MeetingSegment, MeetingSpeaker, ReassignScope } from '../../types'
import { planReassignIds, SCOPE_LABELS } from '../../utils/speakerScope'
import { computeTalkShare, formatTalkMs } from '../../utils/talkShare'
import {
  countHitsBySpeaker,
  searchTimeline,
  splitByRanges,
  type TextRange
} from '../../utils/timelineSearch'
import { EmptyState, PencilIcon } from '../ui'
import TimelineSearchBar, { type SpeakerFilter } from './TimelineSearchBar'

interface Props {
  segments: MeetingSegment[]
  speakers: MeetingSpeaker[]
  cuts: MeetingCut[]
  // 현재 재생 위치(ms). 미니 타임라인 playhead·세그먼트 하이라이트·자동 스크롤에 사용
  currentMs: number
  onSeek: (ms: number) => void
}

function formatMs(ms: number): string {
  const totalSec = Math.floor(ms / 1000)
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function speakerName(spk: MeetingSpeaker): string {
  return spk.display_name ?? spk.label
}

// 화자 교정 결과. SegmentRow 가 오류·안내 문구를 고른다
interface ReassignOutcome {
  error?: string
  changed: number
}

const SCOPES: ReassignScope[] = ['one', 'run', 'forward', 'all']
// 미지정 화자(발화 점유율 막대·점) 색
const UNASSIGNED_COLOR = '#9CA3AF'

export default function SpeakerTimeline({
  segments,
  speakers,
  cuts,
  currentMs,
  onSeek
}: Props): React.ReactNode {
  const { current, reassignSegment, updateSegmentText, addSpeaker, toggleCut, refreshCurrent } =
    useRecordingStore()
  const meetingId = current?.meeting.id

  const speakerMap = useMemo(() => {
    const m = new Map<number, MeetingSpeaker>()
    speakers.forEach((s) => m.set(s.id, s))
    return m
  }, [speakers])

  // 발화 점유율 (화자별 시간·비율·발언 횟수). main 회의록 내보내기와 같은 규칙
  const talkShare = useMemo(() => computeTalkShare(segments, speakers), [segments, speakers])

  const sortedSegments = useMemo(
    () => [...segments].sort((a, b) => a.start_ms - b.start_ms),
    [segments]
  )

  // 세그먼트 사이 enabled cuts
  const enabledCuts = useMemo(() => cuts.filter((c) => c.enabled === 1), [cuts])

  // 미니 타임라인의 총 길이: 저장된 회의 길이와 마지막 세그먼트 끝 중 큰 값
  const durationMs = useMemo(() => {
    const fromMeeting = current?.meeting.duration_ms ?? 0
    const lastEnd = segments.reduce((max, s) => Math.max(max, s.end_ms), 0)
    return Math.max(fromMeeting, lastEnd)
  }, [current?.meeting.duration_ms, segments])

  // 현재 재생 위치가 속한 세그먼트(없으면 직전 세그먼트). 하이라이트·자동 스크롤 기준
  const activeSegId = useMemo(() => {
    let candidate: number | null = null
    for (const s of sortedSegments) {
      if (s.start_ms > currentMs) break
      if (currentMs < s.end_ms) return s.id
      candidate = s.id // 세그먼트 사이 공백이면 가장 최근에 지난 세그먼트를 유지
    }
    return candidate
  }, [sortedSegments, currentMs])

  // 발언 검색: 기억나는 말로 누가 말했는지, 어느 대목이었는지 찾는다
  const [query, setQuery] = useState('')
  const [pickedSpeaker, setPickedSpeaker] = useState<SpeakerFilter>(undefined)
  const [showAll, setShowAll] = useState(false)
  const [focusSegId, setFocusSegId] = useState<number | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  // 재생 위치 자동 스크롤 허용 여부. 검색 중에는 재생이 목록을 끌고 가지 않게 끈다
  const followRef = useRef(true)
  // 검색을 끝냈을 때 돌아갈 마지막 결과
  const lastFocusRef = useRef<number | null>(null)

  const search = useMemo(() => searchTimeline(sortedSegments, query), [sortedSegments, query])
  const searching = search != null
  const speakerCounts = useMemo(() => countHitsBySpeaker(search?.hits ?? []), [search])
  // 고른 화자가 병합·삭제로 사라졌으면 거르지 않는다
  const speakerFilter =
    pickedSpeaker != null && !speakerMap.has(pickedSpeaker) ? undefined : pickedSpeaker
  const hits = useMemo(
    () =>
      (search?.hits ?? []).filter(
        (h) => speakerFilter === undefined || h.speakerId === speakerFilter
      ),
    [search, speakerFilter]
  )
  const hitSegIds = useMemo(() => new Set(hits.flatMap((h) => h.segmentIds)), [hits])
  // 보던 결과가 새 검색에도 있으면 유지하고, 없으면 첫 결과를 본다
  const focusIndex =
    hits.length === 0
      ? -1
      : Math.max(
          0,
          hits.findIndex((h) => focusSegId != null && h.segmentIds.includes(focusSegId))
        )
  const focusHit = focusIndex >= 0 ? hits[focusIndex] : null
  const focusAnchorId = focusHit?.segmentIds[0] ?? null

  const scrollToSegment = useCallback((segId: number) => {
    listRef.current?.querySelector(`[data-seg-id="${segId}"]`)?.scrollIntoView({ block: 'center' })
  }, [])

  // 보는 결과가 바뀌면 그 발언으로 옮긴다. 검색을 지우면 마지막 결과 자리의 전체 대화로 돌아간다.
  // 행의 자동 스크롤 effect(자식)가 먼저 돌므로, followRef 를 여기서 켜야 그 effect 와 겹치지 않는다
  useEffect(() => {
    if (searching) {
      followRef.current = false
      lastFocusRef.current = focusAnchorId
      if (focusAnchorId != null) scrollToSegment(focusAnchorId)
      return
    }
    if (followRef.current) return
    followRef.current = true
    const target = lastFocusRef.current ?? activeSegId
    if (target != null) scrollToSegment(target)
  }, [searching, query, speakerFilter, showAll, focusAnchorId])

  const handleQueryChange = (next: string): void => {
    setQuery(next)
    if (next) return
    setPickedSpeaker(undefined)
    setShowAll(false)
    setFocusSegId(null)
  }

  const moveFocus = (step: 1 | -1): void => {
    if (hits.length === 0) return
    const next = hits[(focusIndex + step + hits.length) % hits.length].segmentIds[0]
    setFocusSegId(next)
    // 결과가 하나뿐이면 effect 가 돌지 않으므로 여기서 다시 보여 준다
    if (next === focusAnchorId) scrollToSegment(next)
  }

  // 찾은 발언의 앞뒤 대화를 본다
  const handleShowContext = useCallback((segId: number) => {
    setFocusSegId(segId)
    setShowAll(true)
  }, [])

  // ⌘F: 검색 칸으로 간다. 한글 자판에서는 key 가 'ㄹ' 이라 code 로 판정한다
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.code !== 'KeyF' || !e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      e.preventDefault()
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const visibleSegments =
    searching && !showAll ? sortedSegments.filter((s) => hitSegIds.has(s.id)) : sortedSegments

  // onReassign을 안정화해 currentMs 변동 시에도 SegmentRow memo가 깨지지 않게 한다
  const handleReassign = useCallback(
    async (segId: number, spkId: number | null, scope: ReassignScope): Promise<ReassignOutcome> => {
      const result = await reassignSegment(segId, spkId, scope)
      await refreshCurrent()
      if (!result) return { error: '화자를 바꾸지 못했습니다', changed: 0 }
      if (!result.success)
        return {
          error: result.error ?? '화자를 바꾸지 못했습니다',
          changed: 0
        }
      return { changed: result.changed }
    },
    [reassignSegment, refreshCurrent]
  )

  // 발언 텍스트 수동 수정 (store 액션이 refreshCurrent까지 수행)
  const handleUpdateText = useCallback(
    async (segId: number, text: string) => {
      await updateSegmentText(segId, text)
    },
    [updateSegmentText]
  )

  // 새 화자를 즉석 추가하고 고른 범위의 세그먼트를 그 화자로 재할당
  const handleAddSpeaker = useCallback(
    async (segId: number, name: string, scope: ReassignScope): Promise<ReassignOutcome> => {
      if (meetingId == null) return { changed: 0 }
      const spkId = await addSpeaker(meetingId, name)
      if (spkId == null) return { error: '화자를 추가하지 못했습니다', changed: 0 }
      return handleReassign(segId, spkId, scope)
    },
    [meetingId, addSpeaker, handleReassign]
  )

  if (segments.length === 0) {
    return (
      <EmptyState compact>
        <p className="text-xs text-gray-400">전사가 완료되면 타임라인이 표시됩니다</p>
      </EmptyState>
    )
  }

  return (
    <div className="space-y-4">
      {/* 발화 점유율: 화자별 발화 시간·비율·발언 횟수 */}
      {talkShare.rows.length > 0 && (
        <div className="space-y-2">
          <p className="text-[11px] font-medium text-gray-400 uppercase tracking-wide">
            발화 점유율
          </p>
          <div className="flex h-2 rounded-full overflow-hidden gap-px">
            {talkShare.rows.map((row) => {
              const color =
                row.speaker_id == null
                  ? UNASSIGNED_COLOR
                  : (speakerMap.get(row.speaker_id)?.color ?? UNASSIGNED_COLOR)
              const width = (row.ms / talkShare.totalMs) * 100
              if (width < 0.5) return null
              return (
                <div
                  key={row.speaker_id ?? 'none'}
                  className="h-full transition-all"
                  style={{ width: `${width}%`, backgroundColor: color }}
                  title={`${row.name}: ${row.pct}%`}
                />
              )
            })}
          </div>
          <div className="space-y-0.5">
            {talkShare.rows.map((row) => {
              const color =
                row.speaker_id == null
                  ? UNASSIGNED_COLOR
                  : (speakerMap.get(row.speaker_id)?.color ?? UNASSIGNED_COLOR)
              return (
                <div
                  key={row.speaker_id ?? 'none'}
                  className="flex items-center gap-2 text-[11px] text-gray-500"
                >
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: color }}
                  />
                  <span className="truncate min-w-0 flex-1 text-gray-600">{row.name}</span>
                  <span className="font-mono tabular-nums text-gray-400">
                    {formatTalkMs(row.ms)}
                  </span>
                  <span className="tabular-nums w-9 text-right">{row.pct}%</span>
                  <span className="tabular-nums text-gray-400">발언 {row.turns}회</span>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* 시간축 미니 타임라인: 화자색 세그먼트 + 재생 위치 playhead (클릭·드래그로 시킹) */}
      {durationMs > 0 && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-medium text-gray-400 uppercase tracking-wide">타임라인</p>
          <div className="relative h-6 bg-gray-100 rounded-md overflow-hidden">
            {sortedSegments.map((seg) => {
              const spk = seg.speaker_id != null ? speakerMap.get(seg.speaker_id) : null
              const left = (seg.start_ms / durationMs) * 100
              const width = Math.max(((seg.end_ms - seg.start_ms) / durationMs) * 100, 0.3)
              const isCut = enabledCuts.some(
                (c) => c.start_ms <= seg.start_ms && c.end_ms >= seg.end_ms
              )
              return (
                <div
                  key={seg.id}
                  className="absolute inset-y-0 pointer-events-none"
                  style={{
                    left: `${left}%`,
                    width: `${width}%`,
                    backgroundColor: isCut ? '#D1D5DB' : (spk?.color ?? '#9CA3AF'),
                    // 검색 중에는 찾은 발언의 위치만 또렷하게 보인다
                    opacity: searching
                      ? hitSegIds.has(seg.id)
                        ? 1
                        : 0.15
                      : isCut
                        ? 0.4
                        : seg.id === activeSegId
                          ? 1
                          : 0.75
                  }}
                  title={`${spk ? speakerName(spk) : '?'} · ${formatMs(seg.start_ms)}`}
                />
              )
            })}
            {/* 재생 위치 playhead */}
            <div
              className="absolute inset-y-0 w-0.5 bg-gray-900 pointer-events-none z-10"
              style={{
                left: `${Math.min((currentMs / durationMs) * 100, 100)}%`
              }}
            />
            {/* 클릭·드래그 시킹용 투명 슬라이더 */}
            <input
              type="range"
              min={0}
              max={durationMs}
              step={100}
              value={Math.min(currentMs, durationMs)}
              onChange={(e) => onSeek(Number(e.target.value))}
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              aria-label="타임라인 재생 위치"
            />
          </div>
        </div>
      )}

      <TimelineSearchBar
        inputRef={searchInputRef}
        query={query}
        onQueryChange={handleQueryChange}
        searching={searching}
        speakerCounts={speakerCounts}
        speakerMap={speakerMap}
        speakerFilter={speakerFilter}
        onSpeakerFilter={setPickedSpeaker}
        focusIndex={focusIndex}
        hitCount={hits.length}
        onMove={moveFocus}
        showAll={showAll}
        onShowAll={setShowAll}
      />

      {searching && hits.length === 0 && (
        <EmptyState compact>
          <p className="text-xs text-gray-500">찾는 발언이 없습니다</p>
          <p className="mt-1 text-[11px] text-gray-400">
            기억나는 단어만 띄어 써 보세요. 순서와 띄어쓰기는 달라도 됩니다.
          </p>
        </EmptyState>
      )}

      {/* 세그먼트 목록 (검색 중에는 찾은 발언만, '전체 대화'를 고르면 모두) */}
      <div ref={listRef} className="space-y-1">
        {visibleSegments.map((seg) => (
          <SegmentRow
            key={seg.id}
            segment={seg}
            segments={segments}
            speakers={speakers}
            speakerMap={speakerMap}
            enabledCuts={enabledCuts}
            meetingId={meetingId}
            isActive={seg.id === activeSegId}
            followRef={followRef}
            matchRanges={hitSegIds.has(seg.id) ? search?.ranges.get(seg.id) : undefined}
            isFocusedHit={focusHit?.segmentIds.includes(seg.id) ?? false}
            onShowContext={searching && !showAll ? handleShowContext : undefined}
            onSeek={onSeek}
            onReassign={handleReassign}
            onUpdateText={handleUpdateText}
            onAddSpeaker={handleAddSpeaker}
          />
        ))}
      </div>

      {/* 컷 목록 */}
      {cuts.length > 0 && (
        <div className="space-y-1 pt-2 border-t border-gray-100">
          <p className="text-[11px] font-medium text-gray-400 uppercase tracking-wide mb-2">
            컷 구간 ({cuts.length})
          </p>
          {cuts.map((cut) => (
            <CutRow
              key={cut.id}
              cut={cut}
              onToggle={async (id, enabled) => {
                await toggleCut(id, enabled)
                await refreshCurrent()
              }}
            />
          ))}
        </div>
      )}
    </div>
  )
}

const SegmentRow = memo(function SegmentRow({
  segment,
  segments,
  speakers,
  speakerMap,
  enabledCuts,
  meetingId: _meetingId,
  isActive,
  followRef,
  matchRanges,
  isFocusedHit,
  onShowContext,
  onSeek,
  onReassign,
  onUpdateText,
  onAddSpeaker
}: {
  segment: MeetingSegment
  segments: MeetingSegment[]
  speakers: MeetingSpeaker[]
  speakerMap: Map<number, MeetingSpeaker>
  enabledCuts: MeetingCut[]
  meetingId: number | undefined
  isActive: boolean
  followRef: React.RefObject<boolean>
  // 검색어와 맞은 글자 구간
  matchRanges: TextRange[] | undefined
  // 지금 보는 검색 결과인지
  isFocusedHit: boolean
  // 있으면 '앞뒤 대화' 버튼을 보인다
  onShowContext: ((segId: number) => void) | undefined
  onSeek: (ms: number) => void
  onReassign: (
    segId: number,
    spkId: number | null,
    scope: ReassignScope
  ) => Promise<ReassignOutcome>
  onUpdateText: (segId: number, text: string) => Promise<void>
  onAddSpeaker: (segId: number, name: string, scope: ReassignScope) => Promise<ReassignOutcome>
}): React.ReactNode {
  const [reassigning, setReassigning] = useState(false)
  const [showReassign, setShowReassign] = useState(false)
  const [scope, setScope] = useState<ReassignScope>('one')
  const [reassignError, setReassignError] = useState<string | null>(null)
  const [changedNotice, setChangedNotice] = useState<number | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [newSpeakerName, setNewSpeakerName] = useState('')
  const rowRef = useRef<HTMLDivElement>(null)

  // 재생이 이 세그먼트에 진입하면 화면 중앙으로 부드럽게 스크롤 (편집·검색 중에는 방해하지 않음)
  useEffect(() => {
    if (isActive && !editing && followRef.current) {
      rowRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
  }, [isActive, editing])

  const spk = segment.speaker_id != null ? speakerMap.get(segment.speaker_id) : null

  // 이 세그먼트가 컷 구간에 완전히 덮이는지
  const isCut = enabledCuts.some(
    (c) => c.start_ms <= segment.start_ms && c.end_ms >= segment.end_ms
  )

  // 여러 발언을 바꿨다는 안내는 2초 뒤 지운다
  useEffect(() => {
    if (changedNotice == null) return
    const t = setTimeout(() => setChangedNotice(null), 2000)
    return () => clearTimeout(t)
  }, [changedNotice])

  // 드롭다운을 열 때마다 범위를 '이 구간만'으로 되돌린다
  const toggleReassign = (): void => {
    setShowReassign((v) => {
      if (!v) setScope('one')
      return !v
    })
  }

  // 고른 범위에 들어가는 발언 수 (안내 문구용)
  const scopeCount = useMemo(
    () => (showReassign ? planReassignIds(segments, segment.id, scope).length : 0),
    [showReassign, segments, segment.id, scope]
  )

  const applyOutcome = (outcome: ReassignOutcome): void => {
    if (outcome.error) {
      setReassignError(outcome.error)
      return
    }
    setReassignError(null)
    if (outcome.changed > 1) setChangedNotice(outcome.changed)
  }

  const handleReassign = async (spkId: number | null): Promise<void> => {
    setReassigning(true)
    setShowReassign(false)
    try {
      applyOutcome(await onReassign(segment.id, spkId, scope))
    } finally {
      setReassigning(false)
    }
  }

  // 새 화자 즉석 추가 후 고른 범위에 바로 할당
  const submitNewSpeaker = async (): Promise<void> => {
    const name = newSpeakerName.trim()
    if (!name) return
    setReassigning(true)
    setShowReassign(false)
    try {
      const outcome = await onAddSpeaker(segment.id, name, scope)
      applyOutcome(outcome)
      if (!outcome.error) setNewSpeakerName('')
    } finally {
      setReassigning(false)
    }
  }

  // '전체' 범위에서 현재·대상 화자가 모두 있으면 화자 병합으로 처리된다
  const willMerge = (targetId: number): boolean =>
    scope === 'all' && segment.speaker_id != null && targetId !== segment.speaker_id

  const startEdit = (): void => {
    setDraft(segment.text)
    setEditing(true)
  }

  const saveEdit = async (): Promise<void> => {
    const next = draft.trim()
    if (next === segment.text) {
      setEditing(false)
      return
    }
    setSaving(true)
    try {
      await onUpdateText(segment.id, next)
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <div
        ref={rowRef}
        data-seg-id={segment.id}
        className={`group flex items-start gap-2 px-2 py-1.5 rounded-md transition-colors scroll-mt-2 ${
          isFocusedHit
            ? 'bg-amber-50 ring-1 ring-amber-300'
            : isActive
              ? 'bg-blue-50 ring-1 ring-blue-200'
              : isCut ? 'opacity-40' : 'hover:bg-gray-100'
        }`}
      >
        {/* 화자 칩 + 재할당 드롭다운 */}
        <div className="relative shrink-0 mt-0.5">
          <button type="button" onClick={toggleReassign} title="화자 변경" disabled={reassigning}>
            <span
              className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold text-white leading-none"
              style={{ backgroundColor: spk?.color ?? '#9CA3AF' }}
            >
              {spk ? (spk.display_name ?? spk.label) : '?'}
              {segment.speaker_corrected === 1 && <span className="opacity-75 text-[8px]">*</span>}
            </span>
          </button>
          {showReassign && (
            <>
              <div className="fixed inset-0 z-20" onClick={() => setShowReassign(false)} />
              <div className="absolute z-30 left-0 top-full mt-1 bg-white border border-gray-200 rounded-lg shadow-lg py-1 min-w-[288px]">
                {/* 바꿀 범위 */}
                <div className="px-2 pt-1 pb-1.5 border-b border-gray-100 mb-1 space-y-1">
                  <div className="flex gap-1" role="group" aria-label="바꿀 범위">
                    {SCOPES.map((sc) => (
                      <button
                        key={sc}
                        type="button"
                        onClick={() => setScope(sc)}
                        aria-pressed={scope === sc}
                        className={`flex-1 text-[11px] px-1.5 py-0.5 rounded transition-colors whitespace-nowrap ${
                          scope === sc
                            ? 'bg-blue-500 text-white'
                            : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                        }`}
                      >
                        {SCOPE_LABELS[sc]}
                      </button>
                    ))}
                  </div>
                  <p className="text-[10px] text-gray-400">
                    {spk ? speakerName(spk) : '화자 없음'} 발언 {scopeCount}개를 바꿉니다
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => handleReassign(null)}
                  className="w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-50 transition-colors"
                >
                  화자 없음
                </button>
                {speakers.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => handleReassign(s.id)}
                    className="w-full text-left px-3 py-1.5 text-xs hover:bg-gray-50 transition-colors flex items-center gap-2"
                  >
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: s.color }}
                    />
                    <span className="text-gray-700">{s.display_name ?? s.label}</span>
                    {willMerge(s.id) && <span className="text-[10px] text-gray-400">(합치기)</span>}
                    {s.id === segment.speaker_id && (
                      <span className="ml-auto text-blue-500 text-[10px]">현재</span>
                    )}
                  </button>
                ))}
                {/* 새 화자 즉석 추가 → 이 세그먼트에 바로 할당 */}
                <div className="border-t border-gray-100 mt-1 px-2 pt-1.5 pb-1">
                  <div className="flex items-center gap-1">
                    <input
                      value={newSpeakerName}
                      onChange={(e) => setNewSpeakerName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void submitNewSpeaker()
                        } else if (e.key === 'Escape') {
                          setShowReassign(false)
                        }
                      }}
                      placeholder="새 화자 이름"
                      className="flex-1 min-w-0 text-xs px-1.5 py-1 border border-gray-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-400"
                    />
                    <button
                      type="button"
                      onClick={() => void submitNewSpeaker()}
                      disabled={!newSpeakerName.trim()}
                      className="shrink-0 text-xs px-2 py-1 rounded bg-blue-50 text-blue-600 hover:bg-blue-100 transition-colors disabled:opacity-40"
                    >
                      추가
                    </button>
                  </div>
                  <p className="text-[10px] text-gray-300 mt-0.5">
                    같은 이름이 있으면 그 화자로 지정
                  </p>
                </div>
              </div>
            </>
          )}
        </div>

        {/* 타임스탬프 */}
        <button
          type="button"
          onClick={() => onSeek(segment.start_ms)}
          className="shrink-0 text-[11px] font-mono text-gray-400 hover:text-blue-500 transition-colors mt-0.5 tabular-nums"
          title="이 위치로 이동"
        >
          [{formatMs(segment.start_ms)}]
        </button>

        {/* 발언 텍스트: 보기 ↔ 편집 */}
        {editing ? (
          <div className="flex-1 space-y-1">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void saveEdit()
                } else if (e.key === 'Escape') {
                  setEditing(false)
                }
              }}
              autoFocus
              rows={Math.min(Math.max(Math.ceil(draft.length / 60), 1), 6)}
              disabled={saving}
              className="w-full text-sm text-gray-700 leading-relaxed px-2 py-1 border border-blue-300 rounded-md resize-none focus:outline-none focus:ring-1 focus:ring-blue-400 disabled:opacity-50 bg-white"
            />
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void saveEdit()}
                disabled={saving}
                className="text-[11px] px-2 py-0.5 rounded-md bg-blue-500 text-white hover:bg-blue-600 transition-colors disabled:opacity-50"
              >
                저장
              </button>
              <button
                type="button"
                onClick={() => setEditing(false)}
                disabled={saving}
                className="text-[11px] px-2 py-0.5 rounded-md text-gray-500 hover:bg-gray-100 transition-colors disabled:opacity-50"
              >
                취소
              </button>
              <span className="text-[10px] text-gray-300">
                Enter 저장 · Shift+Enter 줄바꿈 · Esc 취소
              </span>
            </div>
          </div>
        ) : (
          <>
            <p
              className={`flex-1 text-sm text-gray-700 leading-relaxed cursor-pointer hover:text-gray-900 ${
                isCut ? 'line-through' : ''
              }`}
              onClick={() => onSeek(segment.start_ms)}
              onDoubleClick={startEdit}
              title="클릭: 이 위치로 이동 · 더블클릭: 내용 수정"
            >
              {(matchRanges
                ? splitByRanges(segment.text, matchRanges).map((part, i) =>
                    part.hit ? (
                      <mark key={i} className="bg-yellow-200 text-inherit rounded-sm">
                        {part.text}
                      </mark>
                    ) : (
                      part.text
                    )
                  )
                : segment.text) || <span className="text-gray-300 italic">발언 없음</span>}
              {segment.text_corrected === 1 && (
                <span className="ml-1 text-[10px] text-gray-300 align-top" title="수동 수정됨">
                  *
                </span>
              )}
            </p>
            {onShowContext && (
              <button
                type="button"
                onClick={() => onShowContext(segment.id)}
                className="shrink-0 mt-0.5 text-[11px] text-gray-400 hover:text-blue-500 transition-colors"
                title="전체 대화에서 이 발언의 앞뒤를 봅니다"
              >
                앞뒤 대화
              </button>
            )}
            {/* 내용 수정 버튼 (hover 시 노출) */}
            <button
              type="button"
              onClick={startEdit}
              className="shrink-0 mt-0.5 p-0.5 rounded text-gray-300 opacity-0 group-hover:opacity-100 hover:text-blue-500 hover:bg-blue-50 transition-all"
              title="내용 수정"
            >
              <PencilIcon size={12} />
            </button>
          </>
        )}
      </div>
      {reassignError && <p className="pl-2 mt-0.5 text-[11px] text-red-500">{reassignError}</p>}
      {!reassignError && changedNotice != null && (
        <p className="pl-2 mt-0.5 text-[11px] text-gray-400">발언 {changedNotice}개를 바꿨습니다</p>
      )}
    </div>
  )
})

function CutRow({
  cut,
  onToggle
}: {
  cut: MeetingCut
  onToggle: (id: number, enabled: boolean) => Promise<void>
}): React.ReactNode {
  const [toggling, setToggling] = useState(false)

  const CUT_TYPE_LABELS: Record<MeetingCut['type'], string> = {
    silence: '침묵',
    filler: '필러',
    manual: '수동'
  }

  const handleToggle = async (): Promise<void> => {
    setToggling(true)
    try {
      await onToggle(cut.id, cut.enabled !== 1)
    } finally {
      setToggling(false)
    }
  }

  return (
    <div className="flex items-center gap-2 px-2 py-1 rounded hover:bg-gray-50 transition-colors">
      <span
        className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
          cut.enabled === 1 ? 'bg-orange-100 text-orange-700' : 'bg-gray-100 text-gray-400'
        }`}
      >
        {CUT_TYPE_LABELS[cut.type]}
      </span>
      <span className="text-[11px] font-mono text-gray-400 tabular-nums">
        {formatMs(cut.start_ms)} – {formatMs(cut.end_ms)}
      </span>
      {cut.note && (
        <span className="text-[11px] text-gray-400 truncate max-w-[120px]">"{cut.note}"</span>
      )}
      <span className="flex-1" />
      <button
        type="button"
        onClick={handleToggle}
        disabled={toggling}
        className={`text-[11px] px-2 py-0.5 rounded transition-colors ${
          cut.enabled === 1
            ? 'text-orange-600 hover:bg-orange-50'
            : 'text-gray-400 hover:bg-gray-100'
        } disabled:opacity-50`}
        title={cut.enabled === 1 ? '컷 비활성화' : '컷 활성화'}
      >
        {cut.enabled === 1 ? '비활성화' : '활성화'}
      </button>
    </div>
  )
}
