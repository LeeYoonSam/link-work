import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// node 환경(jsdom 없음)이라 브라우저 미디어 API를 가짜로 대체한다.

class FakeTrack {
  stopped = false
  label = ''
  constructor(public readyState: 'live' | 'ended' = 'live') {}
  private listeners: Record<string, Array<() => void>> = {}
  stop(): void {
    this.stopped = true
  }
  addEventListener(type: string, fn: () => void): void {
    ;(this.listeners[type] ??= []).push(fn)
  }
  fire(type: string): void {
    this.listeners[type]?.forEach((fn) => fn())
  }
}

class FakeStream {
  constructor(
    public tracks: FakeTrack[] = [new FakeTrack()],
    public videoTracks: FakeTrack[] = []
  ) {}
  getTracks(): FakeTrack[] {
    return [...this.tracks, ...this.videoTracks]
  }
  getAudioTracks(): FakeTrack[] {
    return this.tracks
  }
  getVideoTracks(): FakeTrack[] {
    return this.videoTracks
  }
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = []
  static isTypeSupported(): boolean {
    return true
  }
  state: 'inactive' | 'recording' | 'paused' = 'inactive'
  ondataavailable: ((e: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  stopCalls = 0
  // false면 stop()을 불러도 onstop을 발화하지 않는다 (onstop 누락 상황 재현)
  autoFireStop = false

  constructor(
    public stream: unknown,
    public opts: unknown
  ) {
    FakeMediaRecorder.instances.push(this)
  }
  start(): void {
    this.state = 'recording'
  }
  pause(): void {
    this.state = 'paused'
  }
  resume(): void {
    this.state = 'recording'
  }
  stop(): void {
    this.stopCalls++
    if (this.state === 'inactive') return // 실제 MediaRecorder처럼 no-op
    this.state = 'inactive'
    if (this.autoFireStop) this.onstop?.()
  }
  // 테스트용 수동 발화
  emitData(text: string): void {
    this.ondataavailable?.({ data: new Blob([text]) })
  }
  emitUnexpectedStop(): void {
    this.state = 'inactive'
    this.onstop?.()
  }
  emitError(): void {
    this.onerror?.(new Error('boom'))
  }
}

class FakeNode {
  connected: unknown[] = []
  disconnected = false
  connect(target: unknown): void {
    this.connected.push(target)
  }
  disconnect(): void {
    this.disconnected = true
  }
}

class FakeAudioContext {
  static closed = 0
  static sources: FakeNode[] = []
  createMediaStreamSource(): FakeNode {
    const node = new FakeNode()
    FakeAudioContext.sources.push(node)
    return node
  }
  createAnalyser(): FakeNode & { fftSize: number; getFloatTimeDomainData: () => void } {
    return Object.assign(new FakeNode(), { fftSize: 0, getFloatTimeDomainData: () => {} })
  }
  createMediaStreamDestination(): FakeNode & { stream: FakeStream } {
    return Object.assign(new FakeNode(), { stream: new FakeStream() })
  }
  createChannelMerger(): FakeNode {
    return new FakeNode()
  }
  close(): Promise<void> {
    FakeAudioContext.closed++
    return Promise.resolve()
  }
}

let micStream: FakeStream
const getUserMedia = vi.fn()
const getDisplayMedia = vi.fn()

type StoreModule = typeof import('./recorderStore')

async function loadStore(): Promise<StoreModule> {
  vi.resetModules()
  return import('./recorderStore')
}

function lastRecorder(): FakeMediaRecorder {
  return FakeMediaRecorder.instances[FakeMediaRecorder.instances.length - 1]
}

beforeEach(() => {
  vi.useFakeTimers()
  FakeMediaRecorder.instances = []
  FakeAudioContext.closed = 0
  FakeAudioContext.sources = []
  micStream = new FakeStream()
  getUserMedia.mockReset()
  getUserMedia.mockImplementation(async () => micStream)
  getDisplayMedia.mockReset()
  getDisplayMedia.mockImplementation(async () => new FakeStream())

  vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
  vi.stubGlobal('MediaStream', FakeStream)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia,
      getDisplayMedia
    }
  })
  vi.stubGlobal('window', {
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: number) => clearInterval(id)
  })
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal('performance', { now: () => Date.now() })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function startRecording(mod: StoreModule): Promise<FakeMediaRecorder> {
  const ok = await mod.useRecorderStore.getState().start({ source: 'mic', draftId: 7 })
  expect(ok).toBe(true)
  return lastRecorder()
}

describe('recorderStore', () => {
  it('start 성공 시 true를 반환하고 recording 상태가 된다', async () => {
    const mod = await loadStore()
    await startRecording(mod)
    const s = mod.useRecorderStore.getState()
    expect(s.state).toBe('recording')
    expect(s.draftId).toBe(7)
  })

  it('정상 stop: onstop이 오면 청크로 resolve하고 stopped·lastResult가 세팅된다', async () => {
    const mod = await loadStore()
    const rec = await startRecording(mod)
    rec.autoFireStop = true
    rec.emitData('ab')
    rec.emitData('cd')

    const result = await mod.useRecorderStore.getState().stop()
    expect(await result.blob.text()).toBe('abcd')
    expect(result.mime).toBe('audio/webm;codecs=opus')
    const s = mod.useRecorderStore.getState()
    expect(s.state).toBe('stopped')
    expect(s.lastResult).toBe(result)
    expect(micStream.tracks[0].stopped).toBe(true)
  })

  it('[S3] 이미 inactive인 녹음기에서 stop()은 onstop 없이 즉시 resolve한다', async () => {
    const mod = await loadStore()
    const rec = await startRecording(mod)
    rec.emitData('xy')
    rec.state = 'inactive' // 핸들러 없이 멈춘 상태

    const result = await mod.useRecorderStore.getState().stop()
    expect(await result.blob.text()).toBe('xy')
    expect(mod.useRecorderStore.getState().state).toBe('stopped')
  })

  it('[S4] onstop이 오지 않으면 STOP_TIMEOUT_MS 후 지금까지의 청크로 resolve한다', async () => {
    const mod = await loadStore()
    const rec = await startRecording(mod)
    rec.emitData('zz')

    let settled = false
    const p = mod.useRecorderStore
      .getState()
      .stop()
      .then((r) => {
        settled = true
        return r
      })
    expect(rec.stopCalls).toBe(1)

    await vi.advanceTimersByTimeAsync(mod.STOP_TIMEOUT_MS - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toBe(true)
    expect(await (await p).blob.text()).toBe('zz')
    expect(mod.useRecorderStore.getState().state).toBe('stopped')
  })

  it('[S5] 요청 없는 onstop 후 error가 세팅되고 state는 유지되며, 이후 stop()은 보존된 청크로 resolve한다', async () => {
    const mod = await loadStore()
    const rec = await startRecording(mod)
    rec.emitData('keep')
    rec.emitUnexpectedStop()

    let s = mod.useRecorderStore.getState()
    expect(s.error).toBe(mod.UNEXPECTED_STOP_ERROR)
    expect(s.state).toBe('recording')

    const result = await s.stop()
    expect(await result.blob.text()).toBe('keep')
    s = mod.useRecorderStore.getState()
    expect(s.state).toBe('stopped')
    expect(s.lastResult).toBe(result)
  })

  it('[S5] onerror·마이크 트랙 ended도 error 안내를 세팅하고 state를 유지한다', async () => {
    const mod = await loadStore()
    const rec = await startRecording(mod)
    rec.emitError()
    expect(mod.useRecorderStore.getState().error).toBe(mod.UNEXPECTED_STOP_ERROR)
    expect(mod.useRecorderStore.getState().state).toBe('recording')

    mod.useRecorderStore.setState({ error: null })
    getUserMedia.mockRejectedValue(new Error('no device'))
    micStream.tracks[0].fire('ended')
    await vi.runAllTimersAsync()
    expect(mod.useRecorderStore.getState().error).toBe(mod.UNEXPECTED_STOP_ERROR)
    expect(mod.useRecorderStore.getState().state).toBe('recording')
  })

  // 블루투스 이어폰 연결 등으로 기본 입력 장치가 바뀌면 마이크 트랙이 ended로 끝난다.
  // 예전에는 녹음기가 무음을 계속 쓰면서 타이머만 멈춰, 파일(3:15)과 표시 길이(2:42)가 어긋났다.
  describe('마이크 트랙 종료 복구', () => {
    it('마이크를 다시 잡아 같은 녹음기에 이어 붙이고 타이머는 멈추지 않는다', async () => {
      const mod = await loadStore()
      const rec = await startRecording(mod)
      const oldTrack = micStream.tracks[0]
      const oldSource = FakeAudioContext.sources[0]
      const newMic = new FakeStream()
      getUserMedia.mockImplementation(async () => newMic)

      oldTrack.fire('ended')
      expect(mod.useRecorderStore.getState().error).toBe(mod.MIC_RECONNECTING_NOTICE)
      await vi.advanceTimersByTimeAsync(mod.MIC_RECOVERY_DELAYS_MS[0])

      const s = mod.useRecorderStore.getState()
      expect(s.error).toBe(mod.MIC_RECONNECTED_NOTICE)
      expect(s.state).toBe('recording')
      expect(rec.state).toBe('recording')
      expect(FakeMediaRecorder.instances).toHaveLength(1) // 녹음기는 그대로
      expect(oldSource.disconnected).toBe(true)
      expect(oldTrack.stopped).toBe(true)
      const newSource = FakeAudioContext.sources[FakeAudioContext.sources.length - 1]
      expect(newSource).not.toBe(oldSource)
      expect(newSource.connected.length).toBe(2) // 레벨미터 + 녹음 입력

      const before = mod.useRecorderStore.getState().elapsedMs
      await vi.advanceTimersByTimeAsync(1000)
      expect(mod.useRecorderStore.getState().elapsedMs).toBeGreaterThan(before)
    })

    it('다시 잡은 마이크가 또 끊겨도 다시 복구한다', async () => {
      const mod = await loadStore()
      await startRecording(mod)
      const second = new FakeStream()
      const third = new FakeStream()
      getUserMedia.mockImplementationOnce(async () => second)
      micStream.tracks[0].fire('ended')
      await vi.advanceTimersByTimeAsync(mod.MIC_RECOVERY_DELAYS_MS[0])
      getUserMedia.mockImplementationOnce(async () => third)
      second.tracks[0].fire('ended')
      await vi.advanceTimersByTimeAsync(mod.MIC_RECOVERY_DELAYS_MS[0])
      expect(mod.useRecorderStore.getState().error).toBe(mod.MIC_RECONNECTED_NOTICE)
      expect(second.tracks[0].stopped).toBe(true)
    })

    it('끝내 다시 잡지 못하면 녹음기를 멈춰 무음이 쌓이지 않게 하고 저장 안내를 띄운다', async () => {
      const mod = await loadStore()
      const rec = await startRecording(mod)
      rec.emitData('before')
      getUserMedia.mockRejectedValue(new Error('no device'))
      micStream.tracks[0].fire('ended')
      await vi.runAllTimersAsync()

      expect(getUserMedia).toHaveBeenCalledTimes(1 + mod.MIC_RECOVERY_DELAYS_MS.length)
      const s = mod.useRecorderStore.getState()
      expect(s.error).toBe(mod.UNEXPECTED_STOP_ERROR)
      expect(rec.state).toBe('paused')
      const frozen = s.elapsedMs
      await vi.advanceTimersByTimeAsync(5000)
      expect(mod.useRecorderStore.getState().elapsedMs).toBe(frozen)

      rec.autoFireStop = true
      const result = await mod.useRecorderStore.getState().stop()
      expect(await result.blob.text()).toBe('before')
    })

    it('끊긴 마이크와 같은 장치가 남아 있으면 그 장치를 먼저 잡는다(기본 입력이 이어폰으로 바뀐 경우)', async () => {
      const mod = await loadStore()
      await startRecording(mod)
      micStream.tracks[0].label = 'Default - MacBook Pro Microphone'
      const enumerateDevices = vi.fn(async () => [
        { kind: 'audioinput', deviceId: 'default', label: 'Default - Buds Pro' },
        { kind: 'audioinput', deviceId: 'builtin-1', label: 'MacBook Pro Microphone' },
        { kind: 'audioinput', deviceId: 'buds-1', label: 'Buds Pro' }
      ])
      ;(navigator.mediaDevices as unknown as Record<string, unknown>).enumerateDevices = enumerateDevices
      getUserMedia.mockImplementation(async () => new FakeStream())
      micStream.tracks[0].fire('ended')
      await vi.advanceTimersByTimeAsync(mod.MIC_RECOVERY_DELAYS_MS[0])
      expect(getUserMedia).toHaveBeenLastCalledWith({
        audio: {
          echoCancellation: true,
          noiseSuppression: false,
          channelCount: 1,
          deviceId: { exact: 'builtin-1' }
        }
      })
      expect(mod.useRecorderStore.getState().error).toBe(mod.MIC_RECONNECTED_NOTICE)
    })

    it('복구 중 시스템 오디오도 끊겼으면 복구 안내에 그 경고를 함께 띄운다', async () => {
      const mod = await loadStore()
      const sysTrack = new FakeTrack('live')
      getDisplayMedia.mockImplementationOnce(async () => new FakeStream([sysTrack]))
      await mod.useRecorderStore.getState().start({ source: 'mic+system', draftId: 1 })
      getUserMedia.mockImplementation(async () => new FakeStream())
      micStream.tracks[0].fire('ended')
      sysTrack.fire('ended')
      expect(mod.useRecorderStore.getState().error).toBe(mod.MIC_RECONNECTING_NOTICE)
      await vi.advanceTimersByTimeAsync(mod.MIC_RECOVERY_DELAYS_MS[0])
      expect(mod.useRecorderStore.getState().error).toBe(
        `${mod.MIC_RECONNECTED_NOTICE} ${mod.SYSTEM_AUDIO_LOST_ERROR}`
      )
    })

    it('복구에 실패해도 시스템 오디오가 살아 있으면 녹음을 멈추지 않는다(상대 음성 보존)', async () => {
      const mod = await loadStore()
      const sysTrack = new FakeTrack('live')
      getDisplayMedia.mockImplementationOnce(async () => new FakeStream([sysTrack]))
      await mod.useRecorderStore.getState().start({ source: 'mic+system', draftId: 1 })
      const rec = lastRecorder()
      getUserMedia.mockRejectedValue(new Error('no device'))
      micStream.tracks[0].fire('ended')
      // 녹음 타이머(setInterval)가 계속 돌므로 복구 지연 합계만큼만 진행한다
      await vi.advanceTimersByTimeAsync(mod.MIC_RECOVERY_DELAYS_MS.reduce((a, b) => a + b, 0) + 10)
      expect(mod.useRecorderStore.getState().error).toBe(mod.MIC_LOST_SYSTEM_CONTINUES_ERROR)
      expect(rec.state).toBe('recording')
      const before = mod.useRecorderStore.getState().elapsedMs
      await vi.advanceTimersByTimeAsync(1000)
      expect(mod.useRecorderStore.getState().elapsedMs).toBeGreaterThan(before)
    })

    it('일시정지 중 복구에 실패했으면 재개할 때 다시 연결을 시도한다', async () => {
      const mod = await loadStore()
      await startRecording(mod)
      mod.useRecorderStore.getState().pause()
      getUserMedia.mockRejectedValue(new Error('no device'))
      micStream.tracks[0].readyState = 'ended'
      micStream.tracks[0].fire('ended')
      await vi.runAllTimersAsync()
      const callsAfterFail = getUserMedia.mock.calls.length

      const fresh = new FakeStream()
      getUserMedia.mockReset()
      getUserMedia.mockImplementation(async () => fresh)
      mod.useRecorderStore.setState({ error: null })
      mod.useRecorderStore.getState().resume()
      await vi.advanceTimersByTimeAsync(mod.MIC_RECOVERY_DELAYS_MS[0])
      expect(callsAfterFail).toBe(1 + mod.MIC_RECOVERY_DELAYS_MS.length)
      expect(getUserMedia).toHaveBeenCalledTimes(1)
      expect(mod.useRecorderStore.getState().error).toBe(mod.MIC_RECONNECTED_NOTICE)
    })

    it('녹음기가 이미 멈춘 뒤면 마이크를 다시 잡지 않고 녹음 중단 안내를 유지한다', async () => {
      const mod = await loadStore()
      const rec = await startRecording(mod)
      rec.emitUnexpectedStop()
      micStream.tracks[0].fire('ended')
      await vi.runAllTimersAsync()
      expect(getUserMedia).toHaveBeenCalledTimes(1) // 시작할 때 한 번뿐
      expect(mod.useRecorderStore.getState().error).toBe(mod.UNEXPECTED_STOP_ERROR)
    })

    it('복구 중에 취소(reset)하면 새로 잡은 마이크를 바로 놓는다', async () => {
      const mod = await loadStore()
      await startRecording(mod)
      const late = new FakeStream()
      getUserMedia.mockImplementation(async () => late)
      micStream.tracks[0].fire('ended')
      mod.useRecorderStore.getState().reset()
      await vi.runAllTimersAsync()
      expect(mod.useRecorderStore.getState().error).toBeNull()
      expect(mod.useRecorderStore.getState().state).toBe('idle')
      // 지연 뒤 시도 자체를 하지 않거나, 잡았더라도 바로 놓는다
      expect(late.tracks[0].stopped || getUserMedia.mock.calls.length === 1).toBe(true)
    })
  })

  it('[S6] getUserMedia 실패 시 start()는 false를 반환하고 idle·error 상태가 된다', async () => {
    const mod = await loadStore()
    getUserMedia.mockRejectedValueOnce(new Error('Permission denied'))

    const ok = await mod.useRecorderStore.getState().start({ source: 'mic', draftId: 3 })
    expect(ok).toBe(false)
    const s = mod.useRecorderStore.getState()
    expect(s.state).toBe('idle')
    expect(s.draftId).toBeNull()
    expect(s.error).toContain('Permission denied')
    expect(FakeMediaRecorder.instances).toHaveLength(0)
  })

  it('stop() 중복 호출은 같은 Promise를 반환한다', async () => {
    const mod = await loadStore()
    await startRecording(mod)
    const a = mod.useRecorderStore.getState().stop()
    const b = mod.useRecorderStore.getState().stop()
    expect(a).toBe(b)
    expect(lastRecorder().stopCalls).toBe(1)
    await vi.advanceTimersByTimeAsync(mod.STOP_TIMEOUT_MS)
    await a
  })

  it('녹음기가 없으면 stop()은 reject한다', async () => {
    const mod = await loadStore()
    await expect(mod.useRecorderStore.getState().stop()).rejects.toThrow()
  })

  it('reset: 핸들러를 분리하고 녹음 중인 녹음기를 stop하며 상태를 초기화한다', async () => {
    const mod = await loadStore()
    const rec = await startRecording(mod)
    rec.emitData('x')

    mod.useRecorderStore.getState().reset()
    expect(rec.stopCalls).toBe(1)
    expect(rec.onstop).toBeNull()
    expect(rec.ondataavailable).toBeNull()
    expect(rec.onerror).toBeNull()
    const s = mod.useRecorderStore.getState()
    expect(s.state).toBe('idle')
    expect(s.lastResult).toBeNull()
    expect(s.draftId).toBeNull()
    expect(micStream.tracks[0].stopped).toBe(true)
  })

  it('reset: pending stop은 거부되어 기다리는 쪽이 멈추지 않는다', async () => {
    const mod = await loadStore()
    await startRecording(mod)
    const p = mod.useRecorderStore.getState().stop()
    mod.useRecorderStore.getState().reset()
    await expect(p).rejects.toThrow('녹음이 취소되었습니다.')
    // 타임아웃이 남아 있어도 이후 상태를 건드리지 않는다
    await vi.advanceTimersByTimeAsync(mod.STOP_TIMEOUT_MS)
    expect(mod.useRecorderStore.getState().state).toBe('idle')
  })

  it('stopped 이후 reset하면 lastResult가 비워지고 이미 inactive인 녹음기는 다시 stop하지 않는다', async () => {
    const mod = await loadStore()
    const rec = await startRecording(mod)
    rec.autoFireStop = true
    await mod.useRecorderStore.getState().stop()
    expect(mod.useRecorderStore.getState().lastResult).not.toBeNull()

    mod.useRecorderStore.getState().reset()
    expect(rec.stopCalls).toBe(1)
    expect(mod.useRecorderStore.getState().lastResult).toBeNull()
  })

  it('getUserMedia는 noiseSuppression:false·echoCancellation:true·mono로 호출된다', async () => {
    const mod = await loadStore()
    await startRecording(mod)
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: true, noiseSuppression: false, channelCount: 1 }
    })
  })

  it('mic+system: live 시스템 트랙이면 스테레오로 녹음하고 비디오 트랙은 즉시 정지한다', async () => {
    const mod = await loadStore()
    const sysTrack = new FakeTrack('live')
    const videoTrack = new FakeTrack('live')
    getDisplayMedia.mockImplementationOnce(async () => new FakeStream([sysTrack], [videoTrack]))

    const ok = await mod.useRecorderStore.getState().start({ source: 'mic+system', draftId: 1 })
    expect(ok).toBe(true)
    expect(getDisplayMedia).toHaveBeenCalledWith({ audio: true, video: true })
    expect(videoTrack.stopped).toBe(true)
    expect(sysTrack.stopped).toBe(false)
    expect(mod.useRecorderStore.getState().error).toBeNull()

    // 정지 시 시스템 트랙도 정리된다
    lastRecorder().autoFireStop = true
    await mod.useRecorderStore.getState().stop()
    expect(sysTrack.stopped).toBe(true)
  })

  it('mic+system: 시스템 오디오 트랙이 처음부터 ended면 마이크만으로 녹음하고 권한 안내를 띄운다', async () => {
    const mod = await loadStore()
    const deadTrack = new FakeTrack('ended')
    getDisplayMedia.mockImplementationOnce(async () => new FakeStream([deadTrack]))

    const ok = await mod.useRecorderStore.getState().start({ source: 'mic+system', draftId: 2 })
    expect(ok).toBe(true)
    const s = mod.useRecorderStore.getState()
    expect(s.state).toBe('recording')
    expect(s.error).toBe(mod.SYSTEM_AUDIO_PERMISSION_ERROR)
    expect(deadTrack.stopped).toBe(true)
    expect(FakeMediaRecorder.instances).toHaveLength(1)
  })

  it('mic+system: 녹음 중 시스템 트랙이 끝나도 녹음은 유지되고 경고만 띄운다', async () => {
    const mod = await loadStore()
    const sysTrack = new FakeTrack('live')
    getDisplayMedia.mockImplementationOnce(async () => new FakeStream([sysTrack]))

    await mod.useRecorderStore.getState().start({ source: 'mic+system', draftId: 3 })
    await vi.advanceTimersByTimeAsync(1000)
    const before = mod.useRecorderStore.getState().elapsedMs

    sysTrack.readyState = 'ended'
    sysTrack.fire('ended')
    let s = mod.useRecorderStore.getState()
    expect(s.state).toBe('recording')
    expect(s.error).toBe(mod.SYSTEM_AUDIO_LOST_ERROR)
    expect(lastRecorder().state).toBe('recording')

    // 타이머는 계속 흐른다 (마이크 중단 처리와 달리 멈추지 않음)
    await vi.advanceTimersByTimeAsync(1000)
    s = mod.useRecorderStore.getState()
    expect(s.elapsedMs).toBeGreaterThan(before)
  })

  it('mic+system: reset 이후 늦게 온 시스템 트랙 ended는 무시한다', async () => {
    const mod = await loadStore()
    const sysTrack = new FakeTrack('live')
    getDisplayMedia.mockImplementationOnce(async () => new FakeStream([sysTrack]))

    await mod.useRecorderStore.getState().start({ source: 'mic+system', draftId: 4 })
    mod.useRecorderStore.getState().reset()
    sysTrack.fire('ended')
    expect(mod.useRecorderStore.getState().error).toBeNull()
  })
})
