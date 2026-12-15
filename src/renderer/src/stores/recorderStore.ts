import { create } from 'zustand'

export type RecorderState = 'idle' | 'recording' | 'paused' | 'stopped'

export function formatElapsed(ms: number): string {
  const totalSec = Math.floor(ms / 1000)
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export interface RecorderResult {
  blob: Blob
  durationMs: number
  mime: string
}

// stop() 요청 후 onstop을 기다리는 최대 시간. 넘기면 지금까지의 청크로 끝낸다.
export const STOP_TIMEOUT_MS = 5000

export const UNEXPECTED_STOP_ERROR =
  '녹음이 예기치 않게 중단되었습니다. 종료 및 저장을 눌러 지금까지 녹음된 내용을 저장하세요.'

// 시스템 오디오 권한이 없으면 에러 없이 처음부터 ended인 오디오 트랙이 온다
export const SYSTEM_AUDIO_PERMISSION_ERROR =
  '시스템 오디오 권한이 없어 마이크만 녹음합니다. (시스템 설정 > 개인정보 보호 및 보안 > 화면 및 시스템 오디오 녹음)'

// 마이크 트랙이 끝났을 때(블루투스 이어폰 연결·해제로 기본 입력 장치가 바뀜, 장치 분리,
// Chrome의 무입력 감지 등) 다시 연결을 시도하는 지연. 장치 전환이 끝나기를 잠시 기다린다.
export const MIC_RECOVERY_DELAYS_MS = [300, 1500, 4000]
export const MIC_RECONNECTING_NOTICE = '마이크 연결이 끊겨 다시 연결하는 중입니다…'
export const MIC_RECONNECTED_NOTICE =
  '마이크 장치가 바뀌어 다시 연결했습니다. 녹음은 계속됩니다. 끊긴 몇 초는 소리가 비어 있습니다.'
// 마이크를 다시 잡지 못했지만 시스템 오디오(상대 음성)는 살아 있어 녹음을 계속하는 경우
export const MIC_LOST_SYSTEM_CONTINUES_ERROR =
  '마이크를 다시 연결하지 못해 내 목소리는 녹음되지 않습니다. 상대 음성(시스템 오디오)은 계속 녹음합니다.'

// 녹음 도중 시스템 오디오 트랙이 끊긴 경우 — 녹음은 계속하고 경고만 띄운다
export const SYSTEM_AUDIO_LOST_ERROR =
  '시스템 오디오가 끊겨 이후 구간은 상대방 음성이 녹음되지 않습니다. 마이크 녹음은 계속됩니다.'

interface RecorderStore {
  state: RecorderState
  elapsedMs: number
  level: number
  error: string | null
  // 녹음 시작 시 만든 draft 회의 id — 종료 시 saveAndProcess 대상
  draftId: number | null
  saving: boolean
  saveError: string | null
  // 마지막 stop() 결과 — 저장 실패 시 재시도(다시 저장)에 쓰도록 reset 전까지 보존
  lastResult: RecorderResult | null

  // 시작 성공 시 true. 실패하면 자원을 정리하고 error·idle 상태로 false
  start: (opts: { source: 'mic' | 'mic+system'; draftId: number }) => Promise<boolean>
  pause: () => void
  resume: () => void
  stop: () => Promise<RecorderResult>
  reset: () => void
  setSaving: (saving: boolean) => void
  setSaveError: (msg: string | null) => void
}

const PREFERRED_MIME = 'audio/webm;codecs=opus'
const FALLBACK_MIME = 'audio/webm'

// noiseSuppression은 끈다: docs/MEETING_RECORDING.md §11이 노이즈 억제가 large 계열
// whisper의 WER과 화자분리 DER을 악화시킨다는 이유로 후처리에서 금지했는데,
// 입력 단계에서 켜 두면 같은 열화가 그대로 들어가 모순이다.
// echoCancellation은 스피커로 나온 상대 음성이 마이크(L)에 섞이는 것을 막으므로 유지한다.
const MIC_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: false,
  channelCount: 1
}
const MIC_CONSTRAINTS: MediaStreamConstraints = { audio: MIC_AUDIO_CONSTRAINTS }

// 끊긴 마이크와 같은 장치가 아직 있으면 그 장치 id. 기본 입력이 블루투스 이어폰으로 바뀐 경우
// 원래 쓰던 마이크(예: 내장 마이크)를 계속 쓰기 위해서다 — 이어폰 마이크를 열면 이어폰이 통화
// 모드로 바뀌어 음질이 떨어진다. 'default' 트랙의 라벨은 'Default - <장치 이름>' 꼴이다.
async function findSameMicDeviceId(lostLabel: string): Promise<string | null> {
  const name = lostLabel.replace(/^Default - /, '').trim()
  if (!name || typeof navigator.mediaDevices.enumerateDevices !== 'function') return null
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    const same = devices.find(
      (d) =>
        d.kind === 'audioinput' &&
        d.deviceId !== 'default' &&
        d.deviceId !== 'communications' &&
        d.label === name
    )
    return same?.deviceId ?? null
  } catch {
    return null
  }
}

function getSupportedMime(): string {
  if (MediaRecorder.isTypeSupported(PREFERRED_MIME)) return PREFERRED_MIME
  if (MediaRecorder.isTypeSupported(FALLBACK_MIME)) return FALLBACK_MIME
  return ''
}

// 미디어 자원은 React 트리 밖(모듈 레벨)에 둔다.
// 화면(View)이 언마운트되어도 녹음이 끊기지 않아야 하기 때문 —
// 정지 버튼을 누르기 전까지는 어떤 메뉴로 이동해도 녹음이 유지된다.
let micStream: MediaStream | null = null
let systemStream: MediaStream | null = null
let audioCtx: AudioContext | null = null
let mediaRecorder: MediaRecorder | null = null
let chunks: Blob[] = []
let currentMime = ''

let startTime = 0 // 현재 구간 시작 타임스탬프
let accumulated = 0 // 이전 구간까지 누적 ms
let timerId: number | null = null

let analyser: AnalyserNode | null = null
// 마이크 소스 노드와 그 소스를 꽂는 녹음 입력(스테레오면 merger 0번, mono면 destination).
// 마이크가 끊기면 새 스트림의 소스로 갈아 끼운다 — 녹음기는 destination 스트림을 녹음하므로
// 녹음기를 다시 만들 필요가 없다.
let micSource: MediaStreamAudioSourceNode | null = null
let micSink: { node: AudioNode; input: number } | null = null
// 마이크 복구를 진행 중인 세션 번호(같은 세션에서 중복 복구 방지)
let micRecoverySession = 0
// 이번 녹음에서 시스템 오디오 트랙이 끊겼는지 — 마이크 복구 안내가 그 경고를 가리지 않게 한다
let systemAudioLost = false
let rafId: number | null = null

// stop() 진행 상태 — 중복 호출 시 같은 Promise를 돌려주고, onstop/타임아웃 중 먼저 온 쪽으로 끝낸다
let stopPromise: Promise<RecorderResult> | null = null
let stopResolve: (() => void) | null = null
let stopReject: ((err: Error) => void) | null = null
let stopTimeoutId: ReturnType<typeof setTimeout> | null = null
let stopRequested = false

// 녹음 세션 번호 — reset/새 start 이후 늦게 도착한 이전 녹음기의 이벤트를 무시한다
let session = 0

const RECORDER_STOPPED_BODY =
  '녹음기가 예기치 않게 멈췄습니다. 앱에서 종료 및 저장을 눌러 지금까지의 녹음을 저장하세요.'
const MIC_LOST_BODY =
  '마이크 입력이 끊겼습니다. 앱에서 종료 및 저장을 눌러 지금까지의 녹음을 저장하세요.'

// 녹음 이상을 앱 밖에서도 알 수 있게 시스템 알림을 띄운다(회의 중에는 앱을 보고 있지 않다).
function notifyRecording(title: string, body: string): void {
  try {
    if (typeof Notification === 'undefined') return
    new Notification(title, { body })
  } catch {
    // 알림을 못 띄워도 화면 안내는 남는다
  }
}

export const useRecorderStore = create<RecorderStore>((set, get) => {
  const startLevelLoop = (): void => {
    if (!analyser) return
    const buf = new Float32Array(analyser.fftSize)

    const loop = (): void => {
      if (!analyser) return
      analyser.getFloatTimeDomainData(buf)
      let sum = 0
      for (let i = 0; i < buf.length; i++) {
        sum += buf[i] * buf[i]
      }
      const rms = Math.sqrt(sum / buf.length)
      set({ level: Math.min(1, rms * 5) }) // 0..1 스케일링
      rafId = requestAnimationFrame(loop)
    }
    rafId = requestAnimationFrame(loop)
  }

  const stopLevelLoop = (): void => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
    set({ level: 0 })
  }

  // 타이머: 100ms 마다 elapsedMs 갱신
  const startTimer = (): void => {
    startTime = performance.now()
    timerId = window.setInterval(() => {
      set({ elapsedMs: Math.round(accumulated + (performance.now() - startTime)) })
    }, 100)
  }

  const stopTimer = (): void => {
    if (timerId !== null) {
      clearInterval(timerId)
      timerId = null
    }
  }

  // 진행 중인 구간을 누적하고 타이머·레벨미터를 멈춘다 (이미 멈춰 있으면 누적하지 않음)
  const freezeElapsed = (): void => {
    if (timerId !== null) {
      accumulated += performance.now() - startTime
      set({ elapsedMs: Math.round(accumulated) })
    }
    stopTimer()
    stopLevelLoop()
  }

  const clearStopTimeout = (): void => {
    if (stopTimeoutId !== null) {
      clearTimeout(stopTimeoutId)
      stopTimeoutId = null
    }
  }

  // 마이크·시스템 트랙과 AudioContext만 정리 (청크·녹음기는 유지)
  const releaseMedia = (): void => {
    micStream?.getTracks().forEach((t) => t.stop())
    systemStream?.getTracks().forEach((t) => t.stop())
    micStream = null
    systemStream = null

    if (audioCtx) {
      audioCtx.close().catch(() => {})
      audioCtx = null
    }
    analyser = null
    micSource = null
    micSink = null
  }

  // 녹음이 요청 없이 끊겼을 때(onerror·예기치 않은 onstop·마이크 복구 실패).
  // state는 그대로 두어 사용자가 '종료 및 저장'으로 지금까지의 청크를 저장할 수 있게 한다.
  // 녹음기가 아직 돌고 있으면(마이크만 잃은 경우) 일시정지해 무음이 파일에 쌓이지 않게 한다 —
  // 멈춘 타이머와 파일 길이가 어긋나지 않고, 사용자가 늦게 알아채도 파일이 무음으로 길어지지 않는다.
  const handleUnexpectedStop = (body: string = RECORDER_STOPPED_BODY): void => {
    if (stopRequested) return
    freezeElapsed()
    if (mediaRecorder?.state === 'recording') {
      try {
        mediaRecorder.pause()
      } catch {
        // 상태가 꼬였으면 그대로 둔다 — stop()이 지금까지의 청크로 끝낸다
      }
    }
    set({ error: UNEXPECTED_STOP_ERROR })
    notifyRecording('LinkWork 녹음이 멈췄습니다', body)
  }

  const hasLiveTrack = (stream: MediaStream | null): boolean =>
    !!stream && stream.getAudioTracks().some((t) => t.readyState === 'live')

  // 마이크 트랙이 끝나면 복구를 시도한다
  const watchMicTrack = (mic: MediaStream, mySession: number): void => {
    mic.getAudioTracks().forEach((t) =>
      t.addEventListener('ended', () => {
        if (mySession !== session) return
        if (mic !== micStream) return // 이미 갈아 끼운 이전 스트림
        void recoverMic(mySession, t.label)
      })
    )
  }

  // 마이크를 다시 잡아 같은 녹음 입력에 꽂는다. 녹음기·타이머는 계속 돈다(그 사이는 무음).
  // 끊긴 장치가 남아 있으면 그 장치를, 없으면 시스템 기본 입력을 잡는다.
  // MIC_RECOVERY_DELAYS_MS만큼 시도하고 모두 실패하면, 시스템 오디오가 살아 있으면 그것만
  // 계속 녹음하고 아니면 handleUnexpectedStop으로 넘긴다.
  const recoverMic = async (mySession: number, lostLabel = ''): Promise<void> => {
    if (stopRequested || micRecoverySession === mySession) return
    // 녹음기가 이미 멈췄으면(onerror·요청 없는 onstop) 다시 연결해도 녹음되지 않는다 —
    // 떠 있는 녹음 중단 안내를 덮지 않는다.
    if (!mediaRecorder || mediaRecorder.state === 'inactive') return
    if (get().error === UNEXPECTED_STOP_ERROR) return
    micRecoverySession = mySession
    set({ error: MIC_RECONNECTING_NOTICE })
    const alive = (): boolean => mySession === session && !stopRequested
    try {
      for (const delay of MIC_RECOVERY_DELAYS_MS) {
        await new Promise((r) => setTimeout(r, delay))
        if (!alive()) return
        const sameId = await findSameMicDeviceId(lostLabel)
        const candidates: MediaStreamConstraints[] = sameId
          ? [{ audio: { ...MIC_AUDIO_CONSTRAINTS, deviceId: { exact: sameId } } }, MIC_CONSTRAINTS]
          : [MIC_CONSTRAINTS]
        let mic: MediaStream | null = null
        for (const constraints of candidates) {
          try {
            mic = await navigator.mediaDevices.getUserMedia(constraints)
            break
          } catch {
            // 다음 후보로
          }
        }
        if (!mic) continue
        const tracks = mic.getAudioTracks()
        if (!alive() || !audioCtx || !analyser || !micSink || tracks.length === 0) {
          mic.getTracks().forEach((t) => t.stop())
          if (!alive()) return
          continue
        }
        if (tracks.some((t) => t.readyState !== 'live')) {
          mic.getTracks().forEach((t) => t.stop())
          continue
        }
        const source = audioCtx.createMediaStreamSource(mic)
        source.connect(analyser)
        source.connect(micSink.node, 0, micSink.input)
        try {
          micSource?.disconnect()
        } catch {
          // 이미 끊긴 노드 — 무시
        }
        micStream?.getTracks().forEach((t) => t.stop())
        micStream = mic
        micSource = source
        watchMicTrack(mic, mySession)
        set({
          error: systemAudioLost
            ? `${MIC_RECONNECTED_NOTICE} ${SYSTEM_AUDIO_LOST_ERROR}`
            : MIC_RECONNECTED_NOTICE
        })
        return
      }
      if (!alive()) return
      if (hasLiveTrack(systemStream)) {
        // 상대 음성은 아직 들어온다 — 녹음을 멈추지 않는다(멈추면 상대 발언까지 잃는다)
        set({ error: MIC_LOST_SYSTEM_CONTINUES_ERROR })
        notifyRecording('LinkWork 마이크가 끊겼습니다', MIC_LOST_SYSTEM_CONTINUES_ERROR)
        return
      }
      handleUnexpectedStop(MIC_LOST_BODY)
    } finally {
      if (micRecoverySession === mySession) micRecoverySession = 0
    }
  }

  // 모든 트랙과 AudioContext 정리
  const cleanup = async (): Promise<void> => {
    stopLevelLoop()
    stopTimer()
    clearStopTimeout()

    micStream?.getTracks().forEach((t) => t.stop())
    systemStream?.getTracks().forEach((t) => t.stop())
    micStream = null
    systemStream = null

    analyser = null
    micSource = null
    micSink = null
    mediaRecorder = null
    chunks = []
    accumulated = 0
    startTime = 0
    stopPromise = null
    stopResolve = null
    stopReject = null
    stopRequested = false

    if (audioCtx) {
      const ctx = audioCtx
      audioCtx = null
      try {
        await ctx.close()
      } catch {
        // 이미 닫혀있을 수 있음 — 무시
      }
    }
  }

  return {
    state: 'idle',
    elapsedMs: 0,
    level: 0,
    error: null,
    draftId: null,
    saving: false,
    saveError: null,
    lastResult: null,

    start: async (opts) => {
      const mySession = ++session
      set({ error: null, draftId: opts.draftId, lastResult: null })
      systemAudioLost = false

      try {
        // 1) 마이크 스트림 획득 (제약 조건은 MIC_CONSTRAINTS 주석 참고)
        const mic = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS)
        micStream = mic

        // 2) 시스템 오디오 획득 시도 (mic+system 요청 시)
        let sysStream: MediaStream | null = null
        if (opts.source === 'mic+system') {
          try {
            const displayStream = await navigator.mediaDevices.getDisplayMedia({
              audio: true,
              video: true
            })
            // 오디오 트랙만 분리; 비디오 트랙은 즉시 정지
            // (video를 요청하지 않으면 getDisplayMedia가 실패하므로 요청은 유지한다)
            displayStream.getVideoTracks().forEach((t) => t.stop())
            const audioTracks = displayStream.getAudioTracks()
            // 시스템 오디오 권한이 없으면 처음부터 ended인 트랙이 온다 → live만 쓴다
            const liveTracks = audioTracks.filter((t) => t.readyState === 'live')
            if (liveTracks.length > 0) {
              sysStream = new MediaStream(liveTracks)
              audioTracks.filter((t) => t.readyState !== 'live').forEach((t) => t.stop())
            } else {
              audioTracks.forEach((t) => t.stop())
              set({
                error:
                  audioTracks.length > 0
                    ? SYSTEM_AUDIO_PERMISSION_ERROR
                    : '시스템 오디오를 가져올 수 없어 마이크만 녹음합니다.'
              })
            }
          } catch {
            // 사용자 취소 또는 미지원
            set({ error: '시스템 오디오 캡처를 사용할 수 없어 마이크만 녹음합니다.' })
          }
        }
        systemStream = sysStream

        // 3) Web Audio 믹싱
        const ctx = new AudioContext()
        audioCtx = ctx

        // 마이크 소스
        const micSourceNode = ctx.createMediaStreamSource(mic)
        micSource = micSourceNode

        // 레벨미터용 AnalyserNode (마이크 신호 기준)
        const analyserNode = ctx.createAnalyser()
        analyserNode.fftSize = 1024
        analyser = analyserNode
        micSourceNode.connect(analyserNode)

        const dest = ctx.createMediaStreamDestination()

        if (sysStream) {
          // mic=L / system=R 스테레오 분리 → 채널 기반 화자분리('나'/'상대')에 사용
          const merger = ctx.createChannelMerger(2)
          micSourceNode.connect(merger, 0, 0)
          micSink = { node: merger, input: 0 }
          const sysSource = ctx.createMediaStreamSource(sysStream)
          sysSource.connect(merger, 0, 1)
          merger.connect(dest)
        } else {
          // 시스템 오디오가 없으면 mono로 녹음한다. (과거엔 mic을 양 채널에 복제해
          // '2채널인 척'했지만 L≈R이라 채널 분리가 무의미했고 화자 1명으로 붕괴했다.)
          // mono 저장 시 채널 에너지가 없어 main에서 source를 'mic'으로 강등하고,
          // sherpa 임베딩 기반 다화자 분리로 처리한다.
          micSourceNode.connect(dest)
          micSink = { node: dest, input: 0 }
        }

        // 4) MediaRecorder 설정
        const mime = getSupportedMime()
        currentMime = mime
        const recorderOpts: MediaRecorderOptions = mime ? { mimeType: mime } : {}
        const recorder = new MediaRecorder(dest.stream, recorderOpts)
        mediaRecorder = recorder
        chunks = []
        stopRequested = false

        recorder.ondataavailable = (e) => {
          if (mySession !== session) return
          if (e.data && e.data.size > 0) {
            chunks.push(e.data)
          }
        }

        recorder.onstop = () => {
          if (mySession !== session) return
          if (stopRequested) {
            stopResolve?.()
          } else {
            // 요청 없는 중단 — 청크는 보존하고 이후 stop()이 그걸로 끝낸다
            handleUnexpectedStop()
          }
        }

        recorder.onerror = () => {
          if (mySession !== session) return
          handleUnexpectedStop()
        }

        // 마이크 장치가 빠지거나 기본 입력 장치가 바뀌면 트랙이 끝난다 → 다시 연결한다
        watchMicTrack(mic, mySession)

        // 시스템 오디오가 도중에 끊겨도(권한 회수·출력 장치 변경 등) 녹음은 멈추지 않는다.
        // 마이크용 handleUnexpectedStop은 타이머를 멈추므로 쓰지 않고 경고만 띄운다.
        sysStream?.getAudioTracks().forEach((t) =>
          t.addEventListener('ended', () => {
            if (mySession !== session) return
            if (stopRequested) return
            systemAudioLost = true
            // 더 심각한 녹음 중단·마이크 복구 안내가 떠 있으면 덮어쓰지 않는다
            const current = get().error
            if (
              current === UNEXPECTED_STOP_ERROR ||
              current === MIC_RECONNECTING_NOTICE ||
              current === MIC_LOST_SYSTEM_CONTINUES_ERROR
            )
              return
            set({ error: SYSTEM_AUDIO_LOST_ERROR })
          })
        )

        recorder.start(100) // 100ms 청크

        // 5) 타이머 + 레벨루프 시작
        accumulated = 0
        startTimer()
        startLevelLoop()

        set({ state: 'recording' })
        return true
      } catch (err) {
        await cleanup()
        const msg = err instanceof Error ? err.message : String(err)
        set({ error: `녹음을 시작할 수 없습니다: ${msg}`, state: 'idle', draftId: null })
        return false
      }
    },

    pause: () => {
      if (!mediaRecorder || mediaRecorder.state !== 'recording') return

      mediaRecorder.pause()
      // 누적 시간 저장
      freezeElapsed()
      set({ state: 'paused' })
    },

    resume: () => {
      if (!mediaRecorder || mediaRecorder.state !== 'paused') return

      mediaRecorder.resume()
      startTimer()
      startLevelLoop()
      set({ state: 'recording' })
      // 일시정지 중에 마이크가 끊겨 복구하지 못했으면, 그대로 재개하면 무음만 쌓인다 — 다시 연결한다
      if (!hasLiveTrack(micStream)) {
        const lostLabel = micStream?.getAudioTracks()[0]?.label ?? ''
        void recoverMic(session, lostLabel)
      }
    },

    // 절대 무한 대기하지 않는다: 이미 멈춘 녹음기는 즉시, 그 외엔 onstop 또는
    // STOP_TIMEOUT_MS 중 먼저 오는 쪽에서 지금까지의 청크로 끝낸다.
    stop: () => {
      if (stopPromise) return stopPromise

      const recorder = mediaRecorder
      if (!recorder) {
        return Promise.reject(new Error('MediaRecorder가 초기화되지 않았습니다.'))
      }

      stopRequested = true
      // 마지막 구간 누적
      freezeElapsed()

      stopPromise = new Promise<RecorderResult>((resolve, reject) => {
        stopReject = (err) => {
          clearStopTimeout()
          stopResolve = null
          stopReject = null
          reject(err)
        }
        stopResolve = () => {
          clearStopTimeout()
          stopResolve = null
          stopReject = null
          const mime = currentMime || 'audio/webm'
          const result: RecorderResult = {
            blob: new Blob(chunks, { type: mime }),
            durationMs: Math.round(accumulated),
            mime
          }
          // 트랙 정리 (AudioContext 포함)
          releaseMedia()
          set({ state: 'stopped', lastResult: result })
          resolve(result)
        }
      })
      // reset으로 거부된 Promise를 아무도 기다리지 않아도 unhandled rejection이 되지 않게
      stopPromise.catch(() => {})
      const promise = stopPromise

      if (recorder.state === 'inactive') {
        // 이미 멈춘 녹음기(예기치 않은 중단 등) — stop()은 no-op이라 onstop이 오지 않는다
        stopResolve?.()
        return promise
      }

      stopTimeoutId = setTimeout(() => {
        stopTimeoutId = null
        stopResolve?.()
      }, STOP_TIMEOUT_MS)

      try {
        recorder.stop()
      } catch {
        // 상태가 꼬여 stop이 던지면 지금까지의 청크로 끝낸다
        stopResolve?.()
      }
      return promise
    },

    reset: () => {
      session++
      const recorder = mediaRecorder
      if (recorder) {
        // 늦게 오는 이벤트가 새 상태를 건드리지 않게 핸들러를 먼저 분리
        recorder.ondataavailable = null
        recorder.onstop = null
        recorder.onerror = null
        if (recorder.state !== 'inactive') {
          try {
            recorder.stop()
          } catch {
            // 이미 멈춘 경우 — 무시
          }
        }
      }
      // 저장 없이 끝나는 pending stop은 거부해 기다리는 쪽이 멈추지 않게 한다
      stopReject?.(new Error('녹음이 취소되었습니다.'))
      void cleanup()
      set({
        state: 'idle',
        elapsedMs: 0,
        level: 0,
        error: null,
        draftId: null,
        saving: false,
        saveError: null,
        lastResult: null
      })
    },

    setSaving: (saving) => set({ saving }),
    setSaveError: (msg) => set({ saveError: msg })
  }
})
