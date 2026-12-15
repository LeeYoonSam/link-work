// MediaRecorder가 만든 webm(Matroska) 파일에서 오디오 프레임 위치만 뽑아내는 최소 디먹서.
// WebCodecs AudioDecoder에 프레임을 하나씩 넣어 긴 녹음을 조금씩 디코드하는 데 쓴다
// (decodeAudioData는 파일 전체를 float PCM으로 풀어 3시간 스테레오면 4GB를 넘는다).
//
// 다루는 범위: 크기를 모르는(unknown-size) Segment·Cluster, SimpleBlock과 BlockGroup/Block,
// 레이싱 없는 블록. 레이싱이 있거나 오디오 트랙이 없으면 throw한다(호출측이 다른 경로로 폴백).
// 파일 끝이 잘려 있으면(녹음 중 비정상 종료) 마지막 온전한 프레임까지만 돌려주고, 멈춘 위치를
// parsedBytes로 알린다 — 꼬리가 아니라 중간에서 멈췄는지는 호출측이 판단한다.

export interface WebmAudioFrame {
  // 파일 안 프레임 바이트의 시작 위치와 길이
  offset: number
  length: number
  // 절대 시각(µs) = (클러스터 Timecode + 블록 상대 시각) × TimecodeScale
  timestampUs: number
}

export interface WebmAudioTrack {
  codecId: string // 예: 'A_OPUS'
  codecPrivate: Uint8Array | null // Opus면 OpusHead
  sampleRate: number
  channels: number
  frames: WebmAudioFrame[]
  // 읽기를 멈춘 위치. 파일 길이보다 크게 작으면 중간에서 읽지 못한 것이다(호출측이 판단).
  parsedBytes: number
}

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  Info: 0x1549a966,
  TimecodeScale: 0x2ad7b1,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  Audio: 0xe1,
  SamplingFrequency: 0xb5,
  Channels: 0x9f,
  Cluster: 0x1f43b675,
  Timecode: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1
} as const

// 자식을 펼쳐 읽는 마스터 요소. 나머지는 크기만큼 건너뛴다.
const DESCEND = new Set<number>([
  ID.Segment,
  ID.Info,
  ID.Tracks,
  ID.TrackEntry,
  ID.Audio,
  ID.Cluster,
  ID.BlockGroup
])

const TRACK_TYPE_AUDIO = 2

interface TrackInfo {
  number: number
  type: number | null
  codecId: string
  codecPrivate: Uint8Array | null
  sampleRate: number
  channels: number
}

// EBML 가변 길이 정수. 첫 바이트의 선행 0 개수로 길이를 정한다.
function readVint(
  buf: Uint8Array,
  pos: number,
  keepMarker: boolean
): { value: number; length: number; unknown: boolean } | null {
  if (pos >= buf.length) return null
  const first = buf[pos]
  if (first === 0) return null
  let length = 1
  let mask = 0x80
  while (!(first & mask)) {
    mask >>= 1
    length++
  }
  if (pos + length > buf.length) return null
  let value = keepMarker ? first : first & (mask - 1)
  let allOnes = (first & (mask - 1)) === mask - 1
  for (let i = 1; i < length; i++) {
    const b = buf[pos + i]
    if (b !== 0xff) allOnes = false
    value = value * 256 + b
  }
  // 값 비트가 모두 1이면 '크기 모름'(스트리밍 중 쓴 Segment·Cluster)
  return { value, length, unknown: !keepMarker && allOnes }
}

function readUint(buf: Uint8Array, pos: number, size: number): number {
  let v = 0
  for (let i = 0; i < size; i++) v = v * 256 + buf[pos + i]
  return v
}

function readFloat(buf: Uint8Array, pos: number, size: number): number {
  const view = new DataView(buf.buffer, buf.byteOffset + pos, size)
  if (size === 4) return view.getFloat32(0)
  if (size === 8) return view.getFloat64(0)
  return 0
}

function readString(buf: Uint8Array, pos: number, size: number): string {
  let s = ''
  for (let i = 0; i < size; i++) {
    const c = buf[pos + i]
    if (c === 0) break
    s += String.fromCharCode(c)
  }
  return s
}

export function demuxWebmAudio(buf: Uint8Array): WebmAudioTrack {
  const tracks: TrackInfo[] = []
  let currentTrack: TrackInfo | null = null
  let timecodeScale = 1_000_000 // ns, 기본값
  let clusterTimecode = 0
  // 트랙 번호 → 프레임. 오디오 트랙이 정해지기 전에 블록이 올 수도 있어 번호별로 모은다.
  const framesByTrack = new Map<number, WebmAudioFrame[]>()

  const pushBlock = (start: number, size: number): void => {
    const track = readVint(buf, start, false)
    if (!track || size < track.length + 3) return
    const hdr = start + track.length
    const rel = (buf[hdr] << 8) | buf[hdr + 1]
    const relSigned = rel & 0x8000 ? rel - 0x10000 : rel
    const flags = buf[hdr + 2]
    if (flags & 0x06) throw new Error('레이싱된 webm 블록은 지원하지 않습니다.')
    const dataStart = hdr + 3
    const length = start + size - dataStart
    if (length <= 0) return
    const timestampUs = Math.round(((clusterTimecode + relSigned) * timecodeScale) / 1000)
    let list = framesByTrack.get(track.value)
    if (!list) {
      list = []
      framesByTrack.set(track.value, list)
    }
    list.push({ offset: dataStart, length, timestampUs })
  }

  let pos = 0
  while (pos < buf.length) {
    const id = readVint(buf, pos, true)
    if (!id) break
    const size = readVint(buf, pos + id.length, false)
    if (!size) break
    const dataStart = pos + id.length + size.length

    if (DESCEND.has(id.value)) {
      if (id.value === ID.TrackEntry) {
        currentTrack = { number: 0, type: null, codecId: '', codecPrivate: null, sampleRate: 0, channels: 0 }
        tracks.push(currentTrack)
      }
      // 자식을 같은 루프에서 이어 읽는다(크기를 모르는 마스터도 그대로 처리된다).
      pos = dataStart
      continue
    }

    if (size.unknown) break // 크기를 모르는 일반 요소는 건너뛸 수 없다
    const end = dataStart + size.value
    if (end > buf.length) break // 잘린 꼬리 — 여기까지만

    switch (id.value) {
      case ID.TimecodeScale:
        timecodeScale = readUint(buf, dataStart, size.value) || timecodeScale
        break
      case ID.Timecode:
        clusterTimecode = readUint(buf, dataStart, size.value)
        break
      case ID.TrackNumber:
        if (currentTrack) currentTrack.number = readUint(buf, dataStart, size.value)
        break
      case ID.TrackType:
        if (currentTrack) currentTrack.type = readUint(buf, dataStart, size.value)
        break
      case ID.CodecID:
        if (currentTrack) currentTrack.codecId = readString(buf, dataStart, size.value)
        break
      case ID.CodecPrivate:
        if (currentTrack) currentTrack.codecPrivate = buf.slice(dataStart, end)
        break
      case ID.SamplingFrequency:
        if (currentTrack) currentTrack.sampleRate = readFloat(buf, dataStart, size.value)
        break
      case ID.Channels:
        if (currentTrack) currentTrack.channels = readUint(buf, dataStart, size.value)
        break
      case ID.SimpleBlock:
      case ID.Block:
        pushBlock(dataStart, size.value)
        break
      default:
        break
    }
    pos = end
  }

  const audio = tracks.find(
    (t) => t.type === TRACK_TYPE_AUDIO || (t.type === null && t.codecId.startsWith('A_'))
  )
  if (!audio) throw new Error('webm에 오디오 트랙이 없습니다.')

  return {
    codecId: audio.codecId,
    codecPrivate: audio.codecPrivate,
    sampleRate: audio.sampleRate || 48000,
    channels: audio.channels || 1,
    frames: framesByTrack.get(audio.number) ?? [],
    parsedBytes: Math.min(pos, buf.length)
  }
}
