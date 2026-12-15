// 녹음 오디오(webm/opus)를 whisper.cpp 입력 포맷인 16kHz mono 16-bit WAV로 변환한다.
// Chromium 내장 디코더를 사용하므로 ffmpeg 등 외부 의존성이 필요 없다.
// 전사용 WAV는 mono로 유지하고(엔진 호환), 화자분리용 L(mic)/R(system) 에너지는
// 별도 envelope로 추출해 함께 전달한다. (docs/MEETING_RECORDING.md §화자분리)
//
// 경로 두 가지:
//  - 한 번에(decodeAudioData): 파일 전체를 48kHz float PCM으로 푼다. 1시간 스테레오가 약 1.4GB라
//    긴 녹음에서는 메모리 한도를 넘어 실패한다(3시간 15분 녹음 = 약 4.5GB에서 실패를 확인).
//  - 스트리밍(WebCodecs AudioDecoder): webm에서 Opus 프레임을 꺼내 조금씩 디코드하고 바로
//    16k mono로 줄여 쓴다. 메모리는 입력 파일 + 출력 WAV 정도만 쓴다.
// 긴 녹음은 스트리밍만 쓴다 — 한 번에 경로로 폴백하면 렌더러가 메모리 부족으로 죽을 수 있다.

import { demuxWebmAudio } from './webm-demux'
import { WavDownsampler, ChannelEnergyAccumulator, type ChannelEnergyPayload } from './pcm-stream'

const TARGET_SAMPLE_RATE = 16000

// 화자 귀속 해상도. STT segment는 보통 수 초이므로 100ms면 충분하고 데이터도 작다.
const ENERGY_HOP_MS = 100
// L/R이 사실상 동일하면(시스템 오디오 없이 mic을 양 채널에 복제한 경우) 화자분리 의미 없음.
const STEREO_DIFF_THRESHOLD = 0.05

// 한 번에 경로를 써도 되는 길이 상한. 98분 녹음은 이 경로로 변환된 기록이 있고 195분은 실패했다.
// 여유를 두고 60분으로 잡는다. 길이는 타이머 값과 파일 크기 추정 중 큰 쪽으로 본다
// (마이크가 끊기면 타이머가 멈춰 실제보다 짧게 나올 수 있다).
export const LEGACY_DECODE_MAX_MS = 60 * 60 * 1000
// 파일 크기로 길이를 어림할 때 쓰는 최저 비트레이트(bps). 실제(스테레오 Opus 약 128kbps)보다
// 낮게 잡아 길이를 넉넉히(길게) 어림한다.
const MIN_ASSUMED_BITRATE = 64_000

// 스트리밍 결과 검증. 변환한 WAV가 원본을 교체하고 원본은 지워지므로, 조용히 잘린 결과를
// 저장하지 않게 한다. 정상 녹음도 끝이 잘리거나(비정상 종료) 타임스탬프에 짧은 빈틈이 있어
// 여유를 둔다(3시간 15분 녹음에서 빈틈 합 약 15초 = 0.13%).
const MAX_UNPARSED_TAIL_BYTES = 256 * 1024
const MIN_DECODED_RATIO = 0.95
const DECODED_SLACK_MS = 2000

// 디코더 입력 큐 상한. 넘으면 출력이 빠질 때까지 기다려 메모리가 쌓이지 않게 한다.
const DECODE_QUEUE_MAX = 64

export interface WavConversion {
  wav: ArrayBuffer
  durationMs: number
  channelEnergy: ChannelEnergyPayload | null
}

// 타이머 길이와 파일 크기 중 더 긴 쪽으로 어림한 녹음 길이(ms)
export function estimateRecordingMs(blobBytes: number, timerMs: number | null | undefined): number {
  const bySize = (blobBytes * 8 * 1000) / MIN_ASSUMED_BITRATE
  return Math.max(timerMs ?? 0, bySize)
}

/**
 * webm/opus 등 Blob → { 16kHz mono WAV ArrayBuffer, durationMs, channelEnergy }
 * 호출 실패 시 throw (호출측이 원본 저장으로 폴백).
 * channelEnergy는 mic=L/system=R 스테레오가 실제로 분리됐을 때만 반환, 아니면 null.
 * opts.durationMs: 녹음 타이머 길이(경로 선택에만 쓴다).
 */
export async function blobToWav16kMono(
  blob: Blob,
  opts: { durationMs?: number | null } = {}
): Promise<WavConversion> {
  const long = estimateRecordingMs(blob.size, opts.durationMs) > LEGACY_DECODE_MAX_MS
  if (long) return decodeStreaming(blob)
  try {
    return await decodeAllAtOnce(blob)
  } catch (err) {
    // 짧은 녹음은 메모리 위험이 없으니 스트리밍으로 한 번 더 시도한다
    console.warn('[audio] 한 번에 디코드 실패, 스트리밍으로 재시도:', err)
    return decodeStreaming(blob)
  }
}

async function decodeAllAtOnce(blob: Blob): Promise<WavConversion> {
  const arrayBuf = await blob.arrayBuffer()

  // 1) 디코드
  const decodeCtx = new AudioContext()
  let audioBuffer: AudioBuffer
  try {
    audioBuffer = await decodeCtx.decodeAudioData(arrayBuf.slice(0))
  } finally {
    await decodeCtx.close()
  }

  // 2) 화자분리용 L/R 에너지 envelope 추출 (mono 다운믹스 전, 원본 채널에서)
  const channelEnergy = computeChannelEnergy(audioBuffer)

  // 3) 16kHz mono로 리샘플 (전사용)
  const frames = Math.max(1, Math.ceil(audioBuffer.duration * TARGET_SAMPLE_RATE))
  const offline = new OfflineAudioContext(1, frames, TARGET_SAMPLE_RATE)
  const src = offline.createBufferSource()
  src.buffer = audioBuffer
  src.connect(offline.destination)
  src.start()
  const rendered = await offline.startRendering()
  const mono = rendered.getChannelData(0)

  // 4) Float32 → Int16 PCM + WAV 컨테이너
  return {
    wav: encodeWav16(mono, TARGET_SAMPLE_RATE),
    durationMs: Math.round(audioBuffer.duration * 1000),
    channelEnergy
  }
}

/**
 * webm/Opus를 WebCodecs AudioDecoder로 프레임 단위 디코드하며 16k mono WAV로 바로 줄인다.
 * webm이 아니거나 Opus가 아니거나 디코더가 없으면 throw.
 */
async function decodeStreaming(blob: Blob): Promise<WavConversion> {
  if (typeof AudioDecoder === 'undefined' || typeof EncodedAudioChunk === 'undefined') {
    throw new Error('이 환경에는 WebCodecs AudioDecoder가 없습니다.')
  }
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const track = demuxWebmAudio(bytes)
  if (track.codecId !== 'A_OPUS') throw new Error(`지원하지 않는 코덱입니다: ${track.codecId}`)
  if (track.frames.length === 0) throw new Error('webm에 오디오 프레임이 없습니다.')
  if (bytes.length - track.parsedBytes > MAX_UNPARSED_TAIL_BYTES) {
    throw new Error(`webm을 끝까지 읽지 못했습니다 (${track.parsedBytes}/${bytes.length}바이트).`)
  }

  const config: AudioDecoderConfig = {
    codec: 'opus',
    sampleRate: track.sampleRate,
    numberOfChannels: track.channels,
    ...(track.codecPrivate ? { description: track.codecPrivate } : {})
  }
  const support = await AudioDecoder.isConfigSupported(config)
  if (!support.supported) throw new Error('Opus 디코더 설정을 지원하지 않습니다.')

  const lastUs = track.frames[track.frames.length - 1].timestampUs
  const expectedOut = Math.ceil((lastUs / 1e6 + 1) * TARGET_SAMPLE_RATE)

  let downsampler: WavDownsampler | null = null
  let energy: ChannelEnergyAccumulator | null = null
  let outRate = 0
  let failure: unknown = null
  let scratch: Float32Array[] = []

  const onOutput = (data: AudioData): void => {
    try {
      if (failure) return
      const frames = data.numberOfFrames
      const chans = data.numberOfChannels
      if (!downsampler) {
        outRate = data.sampleRate
        downsampler = new WavDownsampler(outRate, TARGET_SAMPLE_RATE, expectedOut)
        energy = new ChannelEnergyAccumulator(outRate, ENERGY_HOP_MS, STEREO_DIFF_THRESHOLD)
      } else if (data.sampleRate !== outRate) {
        throw new Error('디코더 출력 샘플레이트가 도중에 바뀌었습니다.')
      }
      if (scratch.length !== chans || scratch[0].length < frames) {
        scratch = Array.from({ length: chans }, () => new Float32Array(Math.max(frames, 5760)))
      }
      for (let c = 0; c < chans; c++) {
        data.copyTo(scratch[c], { planeIndex: c, format: 'f32-planar', frameCount: frames })
      }
      const views = scratch.map((s) => s.subarray(0, frames))
      downsampler.push(views, frames)
      energy!.push(views, frames)
    } catch (err) {
      failure = err
    } finally {
      data.close()
    }
  }

  const decoder = new AudioDecoder({
    output: onOutput,
    error: (e) => {
      failure = failure ?? e
    }
  })
  try {
    decoder.configure(config)
    for (const f of track.frames) {
      if (failure) break
      decoder.decode(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: f.timestampUs,
          data: bytes.subarray(f.offset, f.offset + f.length)
        })
      )
      if (decoder.decodeQueueSize > DECODE_QUEUE_MAX) await waitForDequeue(decoder)
    }
    if (!failure) await decoder.flush()
  } finally {
    if (decoder.state !== 'closed') decoder.close()
  }
  if (failure) throw failure instanceof Error ? failure : new Error(String(failure))
  if (!downsampler) throw new Error('디코드된 오디오가 없습니다.')

  const ds = downsampler as WavDownsampler
  const inputSamples = ds.inputSamples
  const durationMs = Math.round((inputSamples / outRate) * 1000)
  assertDecodedLength(durationMs, lastUs / 1000)
  const { wav } = ds.finish()
  return {
    wav,
    durationMs,
    channelEnergy: energy!.result()
  }
}

// 디코드된 길이가 마지막 프레임 시각보다 크게 짧으면(디코더가 프레임을 버림) 실패로 본다.
export function assertDecodedLength(decodedMs: number, lastFrameMs: number): void {
  if (decodedMs < lastFrameMs * MIN_DECODED_RATIO - DECODED_SLACK_MS) {
    throw new Error(
      `디코드된 길이(${Math.round(decodedMs / 1000)}초)가 녹음 길이(${Math.round(lastFrameMs / 1000)}초)보다 짧습니다.`
    )
  }
}

// 큐가 빠질 때까지 기다린다. dequeue 이벤트를 놓쳐도 멈추지 않게 짧은 타이머와 경쟁시킨다.
function waitForDequeue(decoder: AudioDecoder): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      decoder.removeEventListener('dequeue', done)
      resolve()
    }
    const timer = setTimeout(done, 50)
    decoder.addEventListener('dequeue', done)
  })
}

/**
 * 스테레오 audioBuffer(L=mic, R=system)에서 hop 구간별 RMS envelope를 계산한다.
 * - 1채널이거나 L/R이 거의 동일하면(시스템 오디오 미캡처) null 반환 → 단일 화자로 폴백.
 */
function computeChannelEnergy(audioBuffer: AudioBuffer): ChannelEnergyPayload | null {
  if (audioBuffer.numberOfChannels < 2) return null

  const L = audioBuffer.getChannelData(0)
  const R = audioBuffer.getChannelData(1)
  const sr = audioBuffer.sampleRate
  const hop = Math.max(1, Math.round((sr * ENERGY_HOP_MS) / 1000))
  const frameCount = Math.max(1, Math.ceil(L.length / hop))

  const left = new Array<number>(frameCount)
  const right = new Array<number>(frameCount)
  let diffAccum = 0
  let energyAccum = 0

  for (let f = 0; f < frameCount; f++) {
    const start = f * hop
    const end = Math.min(start + hop, L.length)
    let sumL = 0
    let sumR = 0
    for (let i = start; i < end; i++) {
      sumL += L[i] * L[i]
      sumR += R[i] * R[i]
    }
    const n = Math.max(1, end - start)
    const rmsL = Math.sqrt(sumL / n)
    const rmsR = Math.sqrt(sumR / n)
    // 소수 4자리로 양자화해 직렬화 크기를 줄인다.
    left[f] = Math.round(rmsL * 10000) / 10000
    right[f] = Math.round(rmsR * 10000) / 10000
    diffAccum += Math.abs(rmsL - rmsR)
    energyAccum += Math.max(rmsL, rmsR)
  }

  if (energyAccum <= 0) return null
  // L≈R(상대 차이가 임계 미만)이면 채널 분리가 무의미 → null
  if (diffAccum / energyAccum < STEREO_DIFF_THRESHOLD) return null

  return { hopMs: ENERGY_HOP_MS, left, right }
}

function encodeWav16(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const numSamples = samples.length
  const buffer = new ArrayBuffer(44 + numSamples * 2)
  const view = new DataView(buffer)

  const writeStr = (offset: number, s: string): void => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }

  // RIFF 헤더
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + numSamples * 2, true)
  writeStr(8, 'WAVE')
  // fmt 청크 (PCM)
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byte rate (sampleRate * blockAlign)
  view.setUint16(32, 2, true) // block align (mono * 16bit/8)
  view.setUint16(34, 16, true) // bits per sample
  // data 청크
  writeStr(36, 'data')
  view.setUint32(40, numSamples * 2, true)

  let offset = 44
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }
  return buffer
}
