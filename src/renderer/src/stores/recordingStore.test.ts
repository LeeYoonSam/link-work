import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useRecordingStore } from './recordingStore'
import type { Meeting } from '../types'

// 재생 이동 예약(#13): 다른 화면이 예약하고 상세 화면이 회의를 열 때 소비한다.
describe('recordingStore pendingSeek', () => {
  beforeEach(() => {
    useRecordingStore.setState({ pendingSeek: null })
  })

  it('다른 회의 id로 소비하면 null을 돌려주고 예약을 남긴다', () => {
    useRecordingStore.getState().setPendingSeek({ meetingId: 3, ms: 65000 })
    expect(useRecordingStore.getState().consumePendingSeek(4)).toBeNull()
    expect(useRecordingStore.getState().pendingSeek).toEqual({ meetingId: 3, ms: 65000 })
  })

  it('같은 회의 id로 소비하면 ms를 돌려주고 비운다', () => {
    useRecordingStore.getState().setPendingSeek({ meetingId: 3, ms: 65000 })
    expect(useRecordingStore.getState().consumePendingSeek(3)).toBe(65000)
    expect(useRecordingStore.getState().pendingSeek).toBeNull()
    expect(useRecordingStore.getState().consumePendingSeek(3)).toBeNull()
  })

  it('예약이 없으면 null', () => {
    expect(useRecordingStore.getState().consumePendingSeek(1)).toBeNull()
  })
})

// F4: 요약이 기본·자동 제목을 요약 제목으로 바꿀 수 있으므로 요약 뒤 목록과 상세를 다시 읽는다.
describe('recordingStore summarizeMeeting', () => {
  const renamed = { id: 9, title: '결제 모듈 배포 점검', title_auto: 1 } as Meeting
  let api: Record<string, ReturnType<typeof vi.fn>>

  beforeEach(() => {
    api = {
      summarize: vi.fn(async () => ({ success: true })),
      list: vi.fn(async () => [renamed]),
      get: vi.fn(async () => ({ meeting: renamed }))
    }
    vi.stubGlobal('window', { api: { recording: api } })
    useRecordingStore.setState({
      meetings: [{ id: 9, title: '제목 없는 회의', title_auto: 1 } as Meeting],
      current: { meeting: { id: 9 } } as never
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    useRecordingStore.setState({ meetings: [], current: null })
  })

  it('요약이 끝나면 목록(recording.list)과 열린 상세를 다시 읽는다', async () => {
    await useRecordingStore.getState().summarizeMeeting(9)
    expect(api.summarize).toHaveBeenCalledWith(9)
    expect(api.list).toHaveBeenCalledTimes(1)
    expect(api.get).toHaveBeenCalledWith(9)
    expect(useRecordingStore.getState().meetings[0].title).toBe('결제 모듈 배포 점검')
  })

  it('요약이 실패해도 목록을 다시 읽는다', async () => {
    api.summarize.mockResolvedValueOnce({ success: false, error: 'x' })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await useRecordingStore.getState().summarizeMeeting(9)
    expect(api.list).toHaveBeenCalledTimes(1)
    api.summarize.mockRejectedValueOnce(new Error('boom'))
    await useRecordingStore.getState().summarizeMeeting(9)
    expect(api.list).toHaveBeenCalledTimes(2)
    err.mockRestore()
  })
})

// 긴 녹음은 WAV 변환이 실패할 수 있다(3시간 15분 녹음에서 실패). 원본을 먼저 저장해 녹음을 지키고,
// '다시 처리'가 원본을 WAV로 바꾼 뒤 처리한다.
describe('recordingStore 녹음 저장과 원본 복구', () => {
  let api: Record<string, ReturnType<typeof vi.fn>>
  const blobToWav = vi.fn()
  const calls: string[] = []

  beforeEach(async () => {
    calls.length = 0
    blobToWav.mockReset()
    const audio = await import('../utils/audio')
    vi.spyOn(audio, 'blobToWav16kMono').mockImplementation(blobToWav)
    api = {
      saveAudio: vi.fn(async (_id: number, _b: ArrayBuffer, meta: { mime: string }) => {
        calls.push(`save:${meta.mime}`)
        return { path: 'x' }
      }),
      list: vi.fn(async () => []),
      get: vi.fn(async () => ({
        meeting: { id: 65, audio_path: '65.webm', duration_ms: 9726774 }
      })),
      process: vi.fn(async () => {
        calls.push('process')
        return { success: false, error: 'x' }
      })
    }
    vi.stubGlobal('window', { api: { recording: api } })
    useRecordingStore.setState({ meetings: [], current: null })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('원본을 먼저 저장하고 WAV로 바꿔 다시 저장한다', async () => {
    blobToWav.mockResolvedValue({ wav: new ArrayBuffer(8), durationMs: 1200, channelEnergy: null })
    await useRecordingStore.getState().saveRecording(7, new Blob(['raw']), 1000, 'audio/webm;codecs=opus')
    expect(calls).toEqual(['save:audio/webm;codecs=opus', 'save:audio/wav'])
    expect(api.saveAudio.mock.calls[1][2]).toEqual({ mime: 'audio/wav', durationMs: 1200 })
    expect(blobToWav).toHaveBeenCalledWith(expect.any(Blob), { durationMs: 1000 })
  })

  it('WAV 변환이 실패해도 원본은 저장돼 있고 throw하지 않는다', async () => {
    blobToWav.mockRejectedValue(new Error('out of memory'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await useRecordingStore.getState().saveRecording(7, new Blob(['raw']), 1000, 'audio/webm')
    expect(calls).toEqual(['save:audio/webm'])
    warn.mockRestore()
  })

  it('다시 처리: 원본(webm)만 남은 녹음은 WAV로 바꿔 저장한 뒤 처리한다', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, blob: async () => new Blob(['webm']) }))
    vi.stubGlobal('fetch', fetchMock)
    blobToWav.mockResolvedValue({ wav: new ArrayBuffer(8), durationMs: 11702754, channelEnergy: null })
    await useRecordingStore.getState().reprocessMeeting(65)
    expect(fetchMock).toHaveBeenCalledWith('linkwork-media://audio/65.webm')
    expect(blobToWav).toHaveBeenCalledWith(expect.any(Blob), { durationMs: 9726774 })
    expect(calls).toEqual(['save:audio/wav', 'process'])
  })

  it('다시 처리: 이미 WAV면 변환하지 않는다', async () => {
    api.get.mockResolvedValue({ meeting: { id: 64, audio_path: '64.wav', duration_ms: 1 } })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await useRecordingStore.getState().reprocessMeeting(64)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(calls).toEqual(['process'])
  })
})

describe('recordingStore 다시 처리 중복 방지', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('같은 회의의 다시 처리가 진행 중이면 두 번째 요청은 무시한다', async () => {
    let release: () => void = () => {}
    const api = {
      get: vi.fn(async () => ({ meeting: { id: 3, audio_path: '3.wav', duration_ms: 1 } })),
      process: vi.fn(
        () => new Promise((r) => (release = () => r({ success: false, error: 'x' })))
      ),
      list: vi.fn(async () => [])
    }
    vi.stubGlobal('window', { api: { recording: api } })
    const first = useRecordingStore.getState().reprocessMeeting(3)
    await vi.waitFor(() => expect(api.process).toHaveBeenCalledTimes(1))
    await useRecordingStore.getState().reprocessMeeting(3)
    expect(api.process).toHaveBeenCalledTimes(1)
    release()
    await first
    // 끝나면 다시 요청할 수 있다
    const again = useRecordingStore.getState().reprocessMeeting(3)
    await vi.waitFor(() => expect(api.process).toHaveBeenCalledTimes(2))
    release()
    await again
  })
})

// 녹음 화면 밖에 있어도 완료 이벤트를 받아야 끝난 회의에 진행 바가 남지 않는다.
// 구독은 App이 메인 창에서 1회 설치한다(subscribeStream).
describe('recordingStore 처리 진행률 스트림', () => {
  let emit: (e: unknown) => void = () => {}

  beforeEach(() => {
    vi.stubGlobal('window', {
      api: {
        recording: {
          onStream: (cb: (e: unknown) => void) => {
            emit = cb
            return () => {}
          },
          list: vi.fn(async () => []),
          get: vi.fn(async () => null)
        }
      }
    })
    useRecordingStore.setState({ processing: {}, cancelling: {}, current: null })
  })

  afterEach(() => vi.unstubAllGlobals())

  it('진행 이벤트는 슬롯을 만들고 done은 그 회의 슬롯만 지운다', () => {
    useRecordingStore.getState().subscribeStream()
    emit({ meetingId: 64, phase: 'compact', progress: 0.01, message: '발화 구간 검출 중…' })
    emit({ meetingId: 65, phase: 'transcribe', progress: 0.5 })
    expect(Object.keys(useRecordingStore.getState().processing)).toEqual(['64', '65'])
    emit({ meetingId: 64, phase: 'done', progress: 1 })
    expect(Object.keys(useRecordingStore.getState().processing)).toEqual(['65'])
  })
})
