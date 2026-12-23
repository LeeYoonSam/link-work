import { describe, expect, it } from 'vitest'
import { countHitsBySpeaker, searchTerms, searchTimeline, splitByRanges } from './timelineSearch'

const seg = (
  id: number,
  speaker_id: number | null,
  text: string
): { id: number; speaker_id: number | null; text: string } => ({ id, speaker_id, text })

const ids = (segments: ReturnType<typeof seg>[], query: string): number[][] | undefined =>
  searchTimeline(segments, query)?.hits.map((h) => h.segmentIds)

/** 강조된 글자만 세그먼트별로 모은다 */
const marked = (segments: ReturnType<typeof seg>[], query: string): Record<number, string[]> => {
  const out: Record<number, string[]> = {}
  const result = searchTimeline(segments, query)
  for (const s of segments) {
    const ranges = result?.ranges.get(s.id)
    if (ranges) out[s.id] = splitByRanges(s.text, ranges).filter((p) => p.hit).map((p) => p.text)
  }
  return out
}

describe('searchTerms', () => {
  it('공백으로 나누고 문장부호·대소문자·중복을 정리한다', () => {
    expect(searchTerms('  QA  배포, qa ')).toEqual(['qa', '배포'])
  })

  it('비교할 글자가 없으면 빈 배열이고 검색하지 않는다', () => {
    expect(searchTerms(' ?! ')).toEqual([])
    expect(searchTimeline([seg(1, 1, '뭐?')], ' ? ')).toBeNull()
  })
})

describe('searchTimeline', () => {
  it('띄어쓰기·문장부호·대소문자가 달라도 찾는다', () => {
    const s = [seg(1, 1, '다음 주, QA 배포일정 봅시다'), seg(2, 2, '네')]
    expect(ids(s, '다음주qa')).toEqual([[1]])
    expect(ids(s, '배포 일정')).toEqual([[1]])
    expect(marked(s, '다음주qa')).toEqual({ 1: ['다음 주, QA'] })
  })

  it('단어 순서가 달라도 찾고, 단어 하나라도 없으면 찾지 않는다', () => {
    const s = [seg(1, 1, '배포는 금요일로 미룹시다')]
    expect(ids(s, '금요일 배포')).toEqual([[1]])
    expect(marked(s, '금요일 배포')).toEqual({ 1: ['배포', '금요일'] })
    expect(ids(s, '금요일 회식')).toEqual([])
  })

  it('같은 화자가 이어서 한 말은 세그먼트 경계를 넘어 찾는다', () => {
    const s = [seg(1, 1, '이번 배포는'), seg(2, 1, '금요일로'), seg(3, 1, '미룹시다'), seg(4, 1, '네')]
    expect(ids(s, '배포는 금요일로 미룹시다')).toEqual([[1, 2, 3]])
    // 단어 하나가 경계에 걸쳐도 찾고 양쪽을 강조한다
    expect(ids(s, '배포는금요일')).toEqual([[1, 2]])
    expect(marked(s, '배포는금요일')).toEqual({ 1: ['배포는'], 2: ['금요일'] })
  })

  it('다른 화자의 말은 이어 붙이지 않는다', () => {
    const s = [seg(1, 1, '이번 배포는'), seg(2, 2, '금요일로')]
    expect(ids(s, '배포 금요일')).toEqual([])
  })

  it('같은 화자라도 세그먼트 3개를 넘게 떨어지면 찾지 않는다', () => {
    const s = [seg(1, 1, '배포'), seg(2, 1, '음'), seg(3, 1, '그'), seg(4, 1, '금요일')]
    expect(ids(s, '배포 금요일')).toEqual([])
    expect(ids(s.slice(1), '음 금요일')).toEqual([[2, 3, 4]])
  })

  it('한 발언에 다 있으면 이웃 발언까지 넓히지 않는다', () => {
    const s = [seg(1, 1, '배포 얘기'), seg(2, 1, '배포는 금요일'), seg(3, 1, '금요일 좋아요')]
    expect(ids(s, '배포 금요일')).toEqual([[2]])
    expect(marked(s, '배포 금요일')).toEqual({ 2: ['배포', '금요일'] })
  })

  it('단어 하나면 이웃한 발언도 따로 센다', () => {
    const s = [seg(1, 1, '배포'), seg(2, 1, '배포'), seg(3, null, '배포')]
    expect(ids(s, '배포')).toEqual([[1], [2], [3]])
    expect(searchTimeline(s, '배포')?.hits.map((h) => h.speakerId)).toEqual([1, 1, null])
  })
})

describe('countHitsBySpeaker', () => {
  it('많은 순으로 세고 미지정은 맨 뒤에 둔다', () => {
    const hit = (speakerId: number | null): { segmentIds: number[]; speakerId: number | null } => ({
      segmentIds: [1],
      speakerId
    })
    expect(countHitsBySpeaker([hit(null), hit(null), hit(null), hit(1), hit(2), hit(2)])).toEqual([
      { speakerId: 2, count: 2 },
      { speakerId: 1, count: 1 },
      { speakerId: null, count: 3 }
    ])
  })
})

describe('splitByRanges', () => {
  it('조각을 이으면 원문과 같다', () => {
    const text = '그 배포 건은 배포!'
    const parts = splitByRanges(text, [
      { start: 2, end: 4 },
      { start: 8, end: 10 }
    ])
    expect(parts.map((p) => p.text).join('')).toBe(text)
    expect(parts.filter((p) => p.hit).map((p) => p.text)).toEqual(['배포', '배포'])
  })
})
