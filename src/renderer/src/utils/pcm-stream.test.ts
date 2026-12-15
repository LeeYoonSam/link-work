import { describe, it, expect } from 'vitest'
import { WavDownsampler, ChannelEnergyAccumulator } from './pcm-stream'

function tone(freq: number, rate: number, seconds: number, amp = 0.5): Float32Array {
  const n = Math.round(rate * seconds)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate)
  return out
}

function readWav(wav: ArrayBuffer): { rate: number; channels: number; samples: Int16Array } {
  const v = new DataView(wav)
  const tag = (o: number): string =>
    String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3))
  expect(tag(0)).toBe('RIFF')
  expect(tag(8)).toBe('WAVE')
  expect(tag(36)).toBe('data')
  const dataBytes = v.getUint32(40, true)
  expect(v.getUint32(4, true)).toBe(36 + dataBytes)
  expect(wav.byteLength).toBe(44 + dataBytes)
  return {
    rate: v.getUint32(24, true),
    channels: v.getUint16(22, true),
    samples: new Int16Array(wav, 44, dataBytes / 2)
  }
}

function rms(a: Int16Array, from: number, to: number): number {
  let s = 0
  for (let i = from; i < to; i++) s += (a[i] / 32768) ** 2
  return Math.sqrt(s / (to - from))
}

function pushInChunks(ds: WavDownsampler, chans: Float32Array[], sizes: number[]): void {
  let pos = 0
  let k = 0
  const total = chans[0].length
  while (pos < total) {
    const n = Math.min(sizes[k++ % sizes.length], total - pos)
    ds.push(
      chans.map((c) => c.subarray(pos, pos + n)),
      n
    )
    pos += n
  }
}

describe('WavDownsampler', () => {
  it('48k 입력을 16k mono WAV로 줄이고 길이는 ceil(입력/3)이다', () => {
    const input = tone(440, 48000, 1.0001)
    const ds = new WavDownsampler(48000, 16000, 100) // 예상치가 모자라도 늘린다
    ds.push([input], input.length)
    const { wav, samples } = ds.finish()
    const parsed = readWav(wav)
    expect(parsed.rate).toBe(16000)
    expect(parsed.channels).toBe(1)
    expect(samples).toBe(Math.ceil(input.length / 3))
  })

  it('통과 대역의 소리는 크기와 위상을 유지한다(지연 없음)', () => {
    const input = tone(1000, 48000, 0.5)
    const ds = new WavDownsampler(48000, 16000, 8000)
    ds.push([input], input.length)
    const out = readWav(ds.finish().wav).samples
    // 가장자리(필터 길이)를 뺀 구간에서 원본을 3칸마다 뽑은 값과 거의 같다
    for (let k = 100; k < out.length - 100; k += 37) {
      expect(Math.abs(out[k] / 32768 - input[k * 3])).toBeLessThan(0.01)
    }
  })

  it('16k의 나이퀴스트 위 소리는 크게 줄인다(접힘 방지)', () => {
    const pass = new WavDownsampler(48000, 16000, 16000)
    const passIn = tone(1000, 48000, 1)
    pass.push([passIn], passIn.length)
    const passOut = readWav(pass.finish().wav).samples

    const stop = new WavDownsampler(48000, 16000, 16000)
    const stopIn = tone(12000, 48000, 1)
    stop.push([stopIn], stopIn.length)
    const stopOut = readWav(stop.finish().wav).samples

    const ratioDb = 20 * Math.log10(rms(stopOut, 200, 15800) / rms(passOut, 200, 15800))
    expect(ratioDb).toBeLessThan(-40)
  })

  it('조각 크기와 무관하게 한 번에 넣은 결과와 같다', () => {
    const L = tone(300, 48000, 0.3)
    const R = tone(700, 48000, 0.3, 0.2)
    const whole = new WavDownsampler(48000, 16000, 5000)
    whole.push([L, R], L.length)
    const a = readWav(whole.finish().wav).samples

    const chunked = new WavDownsampler(48000, 16000, 10)
    pushInChunks(chunked, [L, R], [960, 1, 2880, 7, 480])
    const b = readWav(chunked.finish().wav).samples
    expect(Array.from(b)).toEqual(Array.from(a))
  })

  it('스테레오는 두 채널 평균으로 내린다', () => {
    const L = new Float32Array(4800).fill(0.4)
    const R = new Float32Array(4800).fill(0)
    const ds = new WavDownsampler(48000, 16000, 1600)
    ds.push([L, R], L.length)
    const out = readWav(ds.finish().wav).samples
    expect(out[800] / 32767).toBeCloseTo(0.2, 3)
  })

  it('정수배가 아닌 비율은 거부한다', () => {
    expect(() => new WavDownsampler(44100, 16000, 10)).toThrow()
  })

  it('입력이 없으면 빈 data의 WAV를 낸다', () => {
    const ds = new WavDownsampler(48000, 16000, 10)
    const { wav, samples } = ds.finish()
    expect(samples).toBe(0)
    expect(readWav(wav).samples.length).toBe(0)
  })
})

describe('ChannelEnergyAccumulator', () => {
  it('hop마다 L/R RMS를 쌓고 나머지 꼬리도 한 칸으로 넣는다', () => {
    const acc = new ChannelEnergyAccumulator(48000, 100, 0.05)
    const L = new Float32Array(4800 * 2 + 100).fill(0.5)
    const R = new Float32Array(L.length).fill(0)
    acc.push([L.subarray(0, 5000), R.subarray(0, 5000)], 5000)
    acc.push([L.subarray(5000), R.subarray(5000)], L.length - 5000)
    const r = acc.result()
    expect(r).not.toBeNull()
    expect(r!.hopMs).toBe(100)
    expect(r!.left).toEqual([0.5, 0.5, 0.5])
    expect(r!.right).toEqual([0, 0, 0])
  })

  it('L과 R이 거의 같으면 null(채널 분리 무의미)', () => {
    const acc = new ChannelEnergyAccumulator(48000, 100, 0.05)
    const L = tone(300, 48000, 0.5)
    acc.push([L, L], L.length)
    expect(acc.result()).toBeNull()
  })

  it('mono 입력이면 null', () => {
    const acc = new ChannelEnergyAccumulator(48000, 100, 0.05)
    const L = tone(300, 48000, 0.5)
    acc.push([L], L.length)
    expect(acc.result()).toBeNull()
  })
})
