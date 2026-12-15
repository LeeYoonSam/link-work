// 디코드된 PCM을 조금씩 받아 16kHz mono 16-bit WAV와 화자분리용 채널 에너지를 만든다.
// 긴 녹음을 한 번에 메모리에 풀지 않기 위한 스트리밍 처리 — utils/audio.ts의 WebCodecs 경로가 쓴다.

// 저역 통과 FIR 탭 수(홀수). 48k→16k 기준 계산량과 품질의 절충: 3시간 녹음도 수 초~십수 초.
const FIR_TAPS = 63
// 차단 주파수(Hz). 16k 출력의 나이퀴스트(8kHz)보다 낮게 잡아 접힘을 줄인다.
const CUTOFF_HZ = 7000

const WAV_HEADER_BYTES = 44

function designLowpass(taps: number, cutoff: number): Float32Array {
  // Blackman 창을 씌운 windowed-sinc. cutoff는 입력 샘플레이트에 대한 비율(0~0.5).
  const h = new Float32Array(taps)
  const mid = (taps - 1) / 2
  let sum = 0
  for (let n = 0; n < taps; n++) {
    const x = n - mid
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x)
    const w =
      0.42 - 0.5 * Math.cos((2 * Math.PI * n) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * n) / (taps - 1))
    h[n] = sinc * w
    sum += h[n]
  }
  for (let n = 0; n < taps; n++) h[n] /= sum
  return h
}

/**
 * 입력 레이트의 채널별 float PCM을 받아 mono로 내리고(채널 평균) outRate로 줄여
 * WAV 버퍼(헤더 자리 포함)에 바로 쓴다. 입력 레이트는 outRate의 정수배여야 한다.
 * 출력 k번째 샘플은 입력 k×M번째 샘플을 중심으로 필터링한다(지연 없음).
 */
export class WavDownsampler {
  private readonly factor: number
  private readonly half: number
  private readonly h: Float32Array
  // 아직 다 쓰지 않은 mono 입력. pending[0]의 절대 인덱스가 pendingStart다.
  private pending: Float32Array
  private pendingLen: number
  private pendingStart: number
  private nextCenter = 0
  private totalIn = 0
  private wav: ArrayBuffer
  private out: Int16Array
  private outLen = 0
  private finished = false

  constructor(
    inRate: number,
    readonly outRate: number,
    // 예상 출력 샘플 수. 모자라면 늘리고 남으면 finish에서 잘라낸다.
    expectedOutSamples: number
  ) {
    if (!Number.isInteger(inRate / outRate) || inRate < outRate) {
      throw new Error(`지원하지 않는 샘플레이트 비율입니다: ${inRate} → ${outRate}`)
    }
    this.factor = inRate / outRate
    this.h = this.factor === 1 ? new Float32Array([1]) : designLowpass(FIR_TAPS, CUTOFF_HZ / inRate)
    this.half = (this.h.length - 1) / 2
    // 시작 앞은 0으로 채운 것으로 본다
    this.pending = new Float32Array(Math.max(4096, this.half * 2 + 1))
    this.pendingLen = this.half
    this.pendingStart = -this.half
    const cap = Math.max(1, Math.ceil(expectedOutSamples))
    this.wav = new ArrayBuffer(WAV_HEADER_BYTES + cap * 2)
    this.out = new Int16Array(this.wav, WAV_HEADER_BYTES, cap)
  }

  get inputSamples(): number {
    return this.totalIn
  }

  // channels: 채널별 같은 길이의 float 배열(-1~1)
  push(channels: Float32Array[], frames: number): void {
    if (this.finished) throw new Error('이미 끝난 변환입니다.')
    if (frames <= 0 || channels.length === 0) return
    this.reserve(frames)
    const base = this.pendingLen
    const n = channels.length
    if (n === 1) {
      this.pending.set(channels[0].subarray(0, frames), base)
    } else {
      for (let i = 0; i < frames; i++) {
        let s = 0
        for (let c = 0; c < n; c++) s += channels[c][i]
        this.pending[base + i] = s / n
      }
    }
    this.pendingLen += frames
    this.totalIn += frames
    this.drain(false)
  }

  // 남은 샘플을 마저 내보내고 16kHz mono 16-bit WAV를 돌려준다.
  finish(): { wav: ArrayBuffer; samples: number } {
    if (!this.finished) {
      this.finished = true
      // 끝 뒤도 0으로 채운 것으로 보고 남은 중심을 계산한다
      this.reserve(this.half)
      this.pending.fill(0, this.pendingLen, this.pendingLen + this.half)
      this.pendingLen += this.half
      this.drain(true)
    }
    const bytes = WAV_HEADER_BYTES + this.outLen * 2
    let wav = this.wav
    if (wav.byteLength !== bytes) {
      // 남는 용량을 잘라낸다. transfer(길이)는 복사 없이 줄일 수 있으면 그렇게 한다.
      const transfer = (wav as ArrayBuffer & { transfer?: (n: number) => ArrayBuffer }).transfer
      wav = typeof transfer === 'function' ? transfer.call(wav, bytes) : wav.slice(0, bytes)
      this.wav = wav
      this.out = new Int16Array(wav, WAV_HEADER_BYTES, this.outLen)
    }
    writeWavHeader(new DataView(wav), this.outLen, this.outRate)
    return { wav, samples: this.outLen }
  }

  private reserve(extra: number): void {
    const need = this.pendingLen + extra
    if (need <= this.pending.length) return
    const next = new Float32Array(Math.max(need, this.pending.length * 2))
    next.set(this.pending.subarray(0, this.pendingLen))
    this.pending = next
  }

  private emit(sample: number): void {
    if (this.outLen >= this.out.length) {
      const cap = Math.ceil(this.out.length * 1.25) + 16000
      const next = new ArrayBuffer(WAV_HEADER_BYTES + cap * 2)
      const nextOut = new Int16Array(next, WAV_HEADER_BYTES, cap)
      nextOut.set(this.out.subarray(0, this.outLen))
      this.wav = next
      this.out = nextOut
    }
    const s = sample > 1 ? 1 : sample < -1 ? -1 : sample
    this.out[this.outLen++] = s < 0 ? s * 0x8000 : s * 0x7fff
  }

  private drain(final: boolean): void {
    const { h, half, factor } = this
    const taps = h.length
    const p = this.pending
    const available = this.pendingStart + this.pendingLen // 절대 인덱스 상한(배타)
    while (this.nextCenter + half < available && (!final || this.nextCenter < this.totalIn)) {
      const startIdx = this.nextCenter - half - this.pendingStart
      let acc = 0
      for (let j = 0; j < taps; j++) acc += h[j] * p[startIdx + j]
      this.emit(acc)
      this.nextCenter += factor
    }
    // 다음 중심 계산에 더는 필요 없는 앞부분을 버린다
    const drop = this.nextCenter - half - this.pendingStart
    if (drop > 0) {
      const keep = this.pendingLen - drop
      if (keep > 0) p.copyWithin(0, drop, this.pendingLen)
      this.pendingLen = Math.max(0, keep)
      this.pendingStart += drop
    }
  }
}

function writeWavHeader(view: DataView, samples: number, sampleRate: number): void {
  const writeStr = (offset: number, s: string): void => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + samples * 2, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, 'data')
  view.setUint32(40, samples * 2, true)
}

// 채널 에너지 envelope — main의 ChannelEnergy 타입과 형태를 일치시킨다.
export interface ChannelEnergyPayload {
  hopMs: number
  left: number[]
  right: number[]
}

/**
 * 스테레오(L=mic, R=system) 입력에서 hop 구간별 RMS envelope를 조금씩 쌓는다.
 * 1채널이거나 L/R이 거의 같으면(시스템 오디오 미캡처) result()가 null — 단일 화자로 폴백.
 * 규칙은 utils/audio.ts의 computeChannelEnergy(한 번에 계산하는 경로)와 같다.
 */
export class ChannelEnergyAccumulator {
  private readonly hop: number
  private sumL = 0
  private sumR = 0
  private count = 0
  private readonly left: number[] = []
  private readonly right: number[] = []
  private diffAccum = 0
  private energyAccum = 0
  private stereo = true

  constructor(
    sampleRate: number,
    private readonly hopMs: number,
    private readonly diffThreshold: number
  ) {
    this.hop = Math.max(1, Math.round((sampleRate * hopMs) / 1000))
  }

  push(channels: Float32Array[], frames: number): void {
    if (channels.length < 2) {
      this.stereo = false
      return
    }
    if (!this.stereo) return
    const L = channels[0]
    const R = channels[1]
    for (let i = 0; i < frames; i++) {
      this.sumL += L[i] * L[i]
      this.sumR += R[i] * R[i]
      if (++this.count === this.hop) this.flushHop()
    }
  }

  result(): ChannelEnergyPayload | null {
    if (!this.stereo) return null
    if (this.count > 0) this.flushHop()
    if (this.left.length === 0 || this.energyAccum <= 0) return null
    if (this.diffAccum / this.energyAccum < this.diffThreshold) return null
    return { hopMs: this.hopMs, left: this.left, right: this.right }
  }

  private flushHop(): void {
    const n = Math.max(1, this.count)
    const rmsL = Math.sqrt(this.sumL / n)
    const rmsR = Math.sqrt(this.sumR / n)
    this.left.push(Math.round(rmsL * 10000) / 10000)
    this.right.push(Math.round(rmsR * 10000) / 10000)
    this.diffAccum += Math.abs(rmsL - rmsR)
    this.energyAccum += Math.max(rmsL, rmsR)
    this.sumL = 0
    this.sumR = 0
    this.count = 0
  }
}
