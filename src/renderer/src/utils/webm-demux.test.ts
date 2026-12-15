import { describe, it, expect } from 'vitest'
import { demuxWebmAudio } from './webm-demux'

// ── EBML 바이트를 손으로 조립하는 도우미 ──
function idBytes(id: number): number[] {
  const out: number[] = []
  let v = id
  while (v > 0) {
    out.unshift(v & 0xff)
    v = Math.floor(v / 256)
  }
  return out
}

// 8바이트 크기 필드(0x01 + 7바이트). 'unknown'이면 값 비트를 모두 1로 채운다.
function sizeBytes(size: number | 'unknown'): number[] {
  if (size === 'unknown') return [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]
  const out = [0x01]
  for (let i = 6; i >= 0; i--) out.push(Math.floor(size / 256 ** i) & 0xff)
  return out
}

function el(id: number, body: number[], size?: 'unknown'): number[] {
  return [...idBytes(id), ...sizeBytes(size ?? body.length), ...body]
}

const uint = (v: number, n = 1): number[] => {
  const out: number[] = []
  for (let i = n - 1; i >= 0; i--) out.push(Math.floor(v / 256 ** i) & 0xff)
  return out
}
const str = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0))
const f64 = (v: number): number[] => {
  const b = new DataView(new ArrayBuffer(8))
  b.setFloat64(0, v)
  return Array.from(new Uint8Array(b.buffer))
}

// SimpleBlock 본문: 트랙 번호(1바이트 vint) + 상대 시각(int16) + 플래그 + 데이터
function block(track: number, rel: number, data: number[], flags = 0x80): number[] {
  return [0x80 | track, (rel >> 8) & 0xff, rel & 0xff, flags, ...data]
}

const ebmlHeader = el(0x1a45dfa3, [...el(0x4282, str('webm'))])

function audioTrack(num: number, opts: { codec?: string; type?: number } = {}): number[] {
  return el(0xae, [
    ...el(0xd7, uint(num)),
    ...el(0x83, uint(opts.type ?? 2)),
    ...el(0x86, str(opts.codec ?? 'A_OPUS')),
    ...el(0x63a2, str('OpusHead')),
    ...el(0xe1, [...el(0xb5, f64(48000)), ...el(0x9f, uint(2))])
  ])
}

function file(parts: number[]): Uint8Array {
  return new Uint8Array([...ebmlHeader, ...el(0x18538067, parts, 'unknown')])
}

describe('demuxWebmAudio', () => {
  it('크기를 모르는 Segment·Cluster에서 트랙 정보와 프레임을 읽는다', () => {
    const buf = file([
      ...el(0x1549a966, [...el(0x2ad7b1, uint(1_000_000, 3))]),
      ...el(0x1654ae6b, audioTrack(1)),
      ...el(0x1f43b675, [...el(0xe7, uint(0)), ...el(0xa3, block(1, 0, [1, 2, 3])), ...el(0xa3, block(1, 60, [4, 5]))], 'unknown'),
      ...el(0x1f43b675, [...el(0xe7, uint(5000, 2)), ...el(0xa3, block(1, 20, [6]))], 'unknown')
    ])
    const r = demuxWebmAudio(buf)
    expect(r.codecId).toBe('A_OPUS')
    expect(r.sampleRate).toBe(48000)
    expect(r.channels).toBe(2)
    expect(new TextDecoder().decode(r.codecPrivate!)).toBe('OpusHead')
    expect(r.frames.map((f) => f.timestampUs)).toEqual([0, 60_000, 5_020_000])
    expect(r.parsedBytes).toBe(buf.length)
    expect(r.frames.map((f) => Array.from(buf.subarray(f.offset, f.offset + f.length)))).toEqual([
      [1, 2, 3],
      [4, 5],
      [6]
    ])
  })

  it('BlockGroup 안의 Block도 읽고 다른 트랙의 블록은 버린다', () => {
    const buf = file([
      ...el(0x1654ae6b, [...el(0xae, [...el(0xd7, uint(1)), ...el(0x83, uint(1)), ...el(0x86, str('V_VP8'))]), ...audioTrack(2)]),
      ...el(0x1f43b675, [
        ...el(0xe7, uint(0)),
        ...el(0xa3, block(1, 0, [9, 9])),
        ...el(0xa0, [...el(0xa1, block(2, 10, [7]))])
      ])
    ])
    const r = demuxWebmAudio(buf)
    expect(r.frames).toHaveLength(1)
    expect(buf[r.frames[0].offset]).toBe(7)
    expect(r.frames[0].timestampUs).toBe(10_000)
  })

  it('파일 끝이 잘려 있으면 마지막 온전한 프레임까지만 돌려준다', () => {
    const whole = file([
      ...el(0x1654ae6b, audioTrack(1)),
      ...el(0x1f43b675, [...el(0xe7, uint(0)), ...el(0xa3, block(1, 0, [1, 2])), ...el(0xa3, block(1, 60, [3, 4, 5, 6]))], 'unknown')
    ])
    const cut = whole.subarray(0, whole.length - 2)
    const r = demuxWebmAudio(cut)
    expect(r.frames).toHaveLength(1)
    // 멈춘 위치는 잘린 SimpleBlock의 시작 — 호출측이 남은 바이트로 중간 손상과 구분한다
    expect(r.parsedBytes).toBeLessThan(cut.length)
    expect(cut.length - r.parsedBytes).toBeLessThan(16)
  })

  it('레이싱된 블록이나 오디오 트랙이 없으면 throw한다', () => {
    const laced = file([
      ...el(0x1654ae6b, audioTrack(1)),
      ...el(0x1f43b675, [...el(0xe7, uint(0)), ...el(0xa3, block(1, 0, [1], 0x80 | 0x02))])
    ])
    expect(() => demuxWebmAudio(laced)).toThrow()

    const noAudio = file([...el(0x1654ae6b, [...el(0xae, [...el(0xd7, uint(1)), ...el(0x83, uint(1))])])])
    expect(() => demuxWebmAudio(noAudio)).toThrow()
  })
})
