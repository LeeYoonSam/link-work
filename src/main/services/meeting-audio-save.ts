import { writeFile, unlink } from 'fs/promises'
import { basename, join } from 'path'
import { wavDurationMs } from './wav-util'

// recording:saveAudio 본체. 렌더러는 한 회의를 두 번 저장할 수 있다:
//  1) 녹음 직후 원본(webm) — 긴 녹음의 WAV 변환이 실패하거나 렌더러가 죽어도 녹음이 남게 한다.
//  2) WAV 변환 결과 — 원본을 교체한다. '다시 처리'의 원본 복구도 이 저장이다.

export interface SaveAudioDb {
  prepare(sql: string): {
    get(...params: unknown[]): unknown
    run(...params: unknown[]): unknown
  }
}

export interface ChannelEnergyInput {
  hopMs: number
  left: number[]
  right: number[]
}

export async function saveMeetingAudio(
  db: SaveAudioDb,
  dir: string,
  id: number,
  bytes: ArrayBuffer,
  meta: { mime: string; durationMs: number },
  channelEnergy?: ChannelEnergyInput | null
): Promise<{ path: string }> {
  const row = db.prepare('SELECT id, source, audio_path FROM meetings WHERE id = ?').get(id) as
    | { id: number; source: string; audio_path: string | null }
    | undefined
  if (!row) throw new Error('존재하지 않는 회의입니다.')

  const ext = meta.mime.includes('wav') ? 'wav' : meta.mime.includes('ogg') ? 'ogg' : 'webm'
  const isWav = ext === 'wav'
  const fileName = `${id}.${ext}`
  const filePath = join(dir, fileName)
  await writeFile(filePath, Buffer.from(bytes))

  // 채널 에너지와 source 강등은 변환 결과가 있는 WAV 저장에서만 판단한다 —
  // 원본 저장 때 판단하면 mic+system 녹음이 채널 에너지 없이 'mic'으로 먼저 강등된다.
  let effectiveSource = row.source
  if (isWav) {
    // 화자분리용 채널 에너지 envelope 저장 (재처리 시 재사용). 없으면 이전 파일 정리.
    const hasStereo = !!(channelEnergy && channelEnergy.left.length > 0)
    const energyPath = join(dir, `${id}.channels.json`)
    if (hasStereo) {
      await writeFile(energyPath, JSON.stringify(channelEnergy))
    } else {
      await unlink(energyPath).catch(() => {})
    }
    // mic+system으로 요청했지만 실제 스테레오 채널 분리가 불가능하면(시스템 오디오 미캡처 →
    // mono 녹음 → 채널 에너지 없음) source를 'mic'으로 강등한다. 그래야 화자분리가
    // 채널 어댑터(2화자 고정)가 아니라 sherpa 임베딩 기반 다화자 분리로 라우팅된다.
    if (!hasStereo && row.source === 'mic+system') effectiveSource = 'mic'
  }

  // 길이는 WAV 파일 헤더(ground truth)로 정확히 계산한다. renderer가 보낸 타이머/
  // 디코더 기반 durationMs는 환경에 따라 부정확할 수 있어, WAV면 파일을 신뢰한다.
  const durationMs = wavDurationMs(filePath) ?? Math.round(meta.durationMs)

  db.prepare(
    "UPDATE meetings SET audio_path = ?, audio_mime = ?, duration_ms = ?, source = ?, updated_at = datetime('now','localtime') WHERE id = ?"
  ).run(fileName, meta.mime, durationMs, effectiveSource, id)

  // 원본(webm)을 WAV로 바꿔 저장했으면 이전 파일은 지운다. 이 폴더 안의 이름만 받는다.
  if (row.audio_path && row.audio_path !== fileName && basename(row.audio_path) === row.audio_path) {
    await unlink(join(dir, row.audio_path)).catch(() => {})
  }
  return { path: fileName }
}
