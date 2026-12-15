import { describe, it, expect, vi, afterEach } from 'vitest'
import { assertDecodedLength, blobToWav16kMono, estimateRecordingMs, LEGACY_DECODE_MAX_MS } from './audio'

describe('estimateRecordingMs', () => {
  it('타이머와 파일 크기 어림 중 긴 쪽을 쓴다(마이크가 끊겨 타이머가 멈춘 경우 대비)', () => {
    // 158MB 파일은 64kbps로 어림하면 5시간이 넘는다 — 타이머 2:42보다 길다
    expect(estimateRecordingMs(158_480_883, 9_726_774)).toBeGreaterThan(LEGACY_DECODE_MAX_MS)
    expect(estimateRecordingMs(8_000, 5_000_000)).toBe(5_000_000)
    expect(estimateRecordingMs(8_000, null)).toBe(1_000)
  })
})

describe('blobToWav16kMono 경로 선택', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('긴 녹음은 한 번에 디코드(decodeAudioData)로 가지 않는다 — 메모리 부족으로 렌더러가 죽을 수 있다', async () => {
    const AudioContextSpy = vi.fn()
    vi.stubGlobal('AudioContext', AudioContextSpy)
    // 이 환경에는 AudioDecoder가 없어 스트리밍 경로가 throw한다 → 폴백 없이 그대로 실패해야 한다
    await expect(
      blobToWav16kMono(new Blob(['x']), { durationMs: LEGACY_DECODE_MAX_MS + 1 })
    ).rejects.toThrow()
    expect(AudioContextSpy).not.toHaveBeenCalled()
  })
})

describe('assertDecodedLength', () => {
  it('타임스탬프 빈틈 정도의 차이는 받아들인다(실측: 11,687.76초 / 마지막 프레임 11,702.75초)', () => {
    expect(() => assertDecodedLength(11_687_760, 11_702_754)).not.toThrow()
    expect(() => assertDecodedLength(500, 2_000)).not.toThrow() // 아주 짧은 녹음은 여유 2초
  })

  it('크게 짧으면 throw한다 — 잘린 WAV가 원본을 지우고 교체하지 않게', () => {
    expect(() => assertDecodedLength(5_000_000, 11_702_754)).toThrow()
  })
})
