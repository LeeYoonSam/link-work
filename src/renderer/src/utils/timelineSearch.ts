// 타임라인 발언 검색. 순수 모듈이다.
// 전사 세그먼트는 평균 20자 안팎으로 잘게 끊기므로, 같은 화자가 이어서 한 말은 세그먼트 경계를 넘어 찾는다.

/** 단어들이 흩어져 있어도 같은 발언으로 보는 이어진 세그먼트 수 */
export const MAX_WINDOW_SEGMENTS = 3

interface SearchSegment {
  id: number
  speaker_id: number | null
  text: string
}

/** text 의 [start, end) 글자 구간 */
export interface TextRange {
  start: number
  end: number
}

/** 찾은 발언 하나. 문장이 세그먼트 여러 개에 걸치면 id 가 여러 개다 */
export interface SearchHit {
  segmentIds: number[]
  speakerId: number | null
}

export interface TimelineSearchResult {
  hits: SearchHit[]
  /** 세그먼트 id → 강조할 글자 구간(겹치지 않는 오름차순) */
  ranges: Map<number, TextRange[]>
}

// 전사의 띄어쓰기·문장부호는 들쭉날쭉해 비교에서 뺀다
const IGNORED = /[\s\p{P}]/u

function normalize(text: string): string {
  return [...text.normalize('NFC').toLowerCase()].filter((ch) => !IGNORED.test(ch)).join('')
}

/** 검색어를 공백으로 나눈 단어들. 비교할 글자가 없으면 [] */
export function searchTerms(query: string): string[] {
  return [...new Set(query.split(/\s+/).map(normalize).filter(Boolean))]
}

interface Occurrence {
  term: number
  // 정규화 문자열에서의 위치 [from, to)
  from: number
  to: number
  firstSeg: number
  lastSeg: number
}

interface Window {
  first: number
  last: number
}

/**
 * 시간순 세그먼트에서 검색어를 찾는다. 단어는 순서와 무관하게 모두 있어야 하고, 같은 화자가 이어서
 * 말한 세그먼트 MAX_WINDOW_SEGMENTS 개 안에 모여 있으면 된다. 검색할 글자가 없으면 null.
 */
export function searchTimeline(
  segments: SearchSegment[],
  query: string
): TimelineSearchResult | null {
  const terms = searchTerms(query)
  if (terms.length === 0) return null
  const result: TimelineSearchResult = { hits: [], ranges: new Map() }
  let start = 0
  while (start < segments.length) {
    const speakerId = segments[start].speaker_id ?? null
    let end = start + 1
    while (end < segments.length && (segments[end].speaker_id ?? null) === speakerId) end++
    searchRun(segments.slice(start, end), speakerId, terms, result)
    start = end
  }
  return result
}

/** 한 화자가 이어서 말한 세그먼트 묶음을 이어 붙여 찾는다 */
function searchRun(
  run: SearchSegment[],
  speakerId: number | null,
  terms: string[],
  result: TimelineSearchResult
): void {
  // 정규화 문자열의 글자마다 원문 위치를 적어 둔다
  let joined = ''
  const segAt: number[] = []
  const startAt: number[] = []
  const endAt: number[] = []
  run.forEach((seg, segIndex) => {
    let offset = 0
    for (const ch of seg.text) {
      if (!IGNORED.test(ch)) {
        const lower = ch.toLowerCase()
        for (let k = 0; k < lower.length; k++) {
          segAt.push(segIndex)
          startAt.push(offset)
          endAt.push(offset + ch.length)
        }
        joined += lower
      }
      offset += ch.length
    }
  })

  const occurrences: Occurrence[] = []
  for (let term = 0; term < terms.length; term++) {
    const len = terms[term].length
    let from = joined.indexOf(terms[term])
    if (from < 0) return
    while (from >= 0) {
      const to = from + len
      occurrences.push({ term, from, to, firstSeg: segAt[from], lastSeg: segAt[to - 1] })
      from = joined.indexOf(terms[term], to)
    }
  }

  // 모든 단어를 담는 가장 짧은 창만 남긴다. 한 발언 안에 다 있으면 이웃 발언까지 넓히지 않는다
  const starts = [...new Set(occurrences.map((o) => o.firstSeg))].sort((a, b) => a - b)
  const windows: Window[] = []
  for (let size = 1; size <= MAX_WINDOW_SEGMENTS; size++) {
    for (const first of starts) {
      const last = first + size - 1
      if (last >= run.length) continue
      if (windows.some((w) => w.first >= first && w.last <= last)) continue
      const found = new Set<number>()
      for (const o of occurrences) if (o.firstSeg >= first && o.lastSeg <= last) found.add(o.term)
      if (found.size === terms.length) windows.push({ first, last })
    }
  }

  // 세그먼트를 나눠 갖는 창은 한 발언으로 합친다
  windows.sort((a, b) => a.first - b.first)
  const merged: Window[] = []
  for (const w of windows) {
    const prev = merged[merged.length - 1]
    if (prev && w.first <= prev.last) prev.last = Math.max(prev.last, w.last)
    else merged.push({ ...w })
  }

  for (const w of merged) {
    result.hits.push({
      segmentIds: run.slice(w.first, w.last + 1).map((s) => s.id),
      speakerId
    })
    const marked = new Set<number>()
    for (const o of occurrences) {
      if (o.firstSeg < w.first || o.lastSeg > w.last) continue
      for (let p = o.from; p < o.to; p++) marked.add(p)
    }
    let prevPos = -2
    for (const p of [...marked].sort((a, b) => a - b)) {
      const id = run[segAt[p]].id
      const list = result.ranges.get(id) ?? []
      const tail = list[list.length - 1]
      // 이어진 글자는 사이의 띄어쓰기까지 한 덩어리로 칠한다
      if (tail && p === prevPos + 1) tail.end = endAt[p]
      else list.push({ start: startAt[p], end: endAt[p] })
      result.ranges.set(id, list)
      prevPos = p
    }
  }
}

/** 화자별 찾은 발언 수. 많은 순(같으면 먼저 말한 순), 미지정(null)은 맨 뒤 */
export function countHitsBySpeaker(
  hits: SearchHit[]
): Array<{ speakerId: number | null; count: number }> {
  const counts = new Map<number | null, number>()
  for (const h of hits) counts.set(h.speakerId, (counts.get(h.speakerId) ?? 0) + 1)
  return [...counts]
    .map(([speakerId, count]) => ({ speakerId, count }))
    .sort((a, b) => Number(a.speakerId === null) - Number(b.speakerId === null) || b.count - a.count)
}

/** 원문을 강조 조각과 나머지 조각으로 나눈다 */
export function splitByRanges(
  text: string,
  ranges: TextRange[]
): Array<{ text: string; hit: boolean }> {
  const parts: Array<{ text: string; hit: boolean }> = []
  let pos = 0
  for (const r of ranges) {
    if (r.start > pos) parts.push({ text: text.slice(pos, r.start), hit: false })
    parts.push({ text: text.slice(r.start, r.end), hit: true })
    pos = r.end
  }
  if (pos < text.length) parts.push({ text: text.slice(pos), hit: false })
  return parts
}
