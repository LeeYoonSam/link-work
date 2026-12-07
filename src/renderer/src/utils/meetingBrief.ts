import type { MeetingSummary } from '../types'

// 회의록 메뉴의 간소화 문서. 저장된 요약에서 "무엇이 정해졌고 누가 무엇을 해야 하는가"만 골라
// Markdown 으로 만든다. 주제별 포인트·키워드·근거 시각·전사는 녹음 화면의 요약이 맡는다.

// 요약 문장 안의 줄바꿈은 목록 항목을 깨므로 한 줄로 편다
function oneLine(s: string | null | undefined): string {
  return (s ?? '').replace(/\s+/g, ' ').trim()
}

function section(title: string, lines: string[]): string[] {
  return lines.length > 0 ? [`## ${title}`, '', ...lines, ''] : []
}

function bullets(items: Array<string | null | undefined>): string[] {
  return items.map(oneLine).filter(Boolean).map((s) => `- ${s}`)
}

/** 간소화 회의록 본문(제목·메타 줄 제외). 내용이 없는 구획은 넣지 않는다. 요약이 비면 '' */
export function buildMeetingBriefBody(summary: MeetingSummary): string {
  const out: string[] = []
  const tldr = oneLine(summary.tldr)
  out.push(...section('결론', tldr ? [tldr] : []))
  out.push(...section('결정사항', bullets(summary.decisions.map((d) => d.text))))
  out.push(
    ...section(
      '액션아이템',
      summary.action_items
        .map((a) => ({ a, text: oneLine(a.text) }))
        .filter(({ text }) => text)
        .map(({ a, text }) => {
          const extra = [oneLine(a.assignee), oneLine(a.due)].filter(Boolean).join(' · ')
          return `- [${a.todo_id != null ? 'x' : ' '}] ${text}${extra ? ` (${extra})` : ''}`
        })
    )
  )
  out.push(...section('미결 질문', bullets(summary.open_questions.map((q) => q.text))))
  out.push(...section('다룬 주제', bullets(summary.topics.map((t) => t.title))))
  // 구버전 요약에만 값이 있다. 구버전의 핵심 포인트는 회의당 수십 개라 넣지 않는다
  out.push(...section('다음 단계', bullets(summary.next_steps)))
  return out.join('\n').trimEnd()
}

/** 복사용 전체 문서: 제목 → 메타 줄 → 본문 */
export function buildMeetingBriefMarkdown(title: string, meta: string, summary: MeetingSummary | null): string {
  const body = summary ? buildMeetingBriefBody(summary) : ''
  return [`# ${title}`, meta, body].filter(Boolean).join('\n\n') + '\n'
}
