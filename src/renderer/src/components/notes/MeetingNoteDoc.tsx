import { useEffect, useState } from 'react'
import { useMeetingNotesStore } from '../../stores/meetingNotesStore'
import { useNavigationStore } from '../../stores/navigationStore'
import { useRecordingStore } from '../../stores/recordingStore'
import { useQuickAddStore } from '../../stores/quickAddStore'
import { EmptyState, button } from '../ui'
import { formatDuration } from './MeetingNoteList'
import { meetingTodoPrefill } from '../todo/sourceLink'
import MarkdownContent from '../memo/MarkdownContent'
import { buildMeetingBriefBody, buildMeetingBriefMarkdown } from '../../utils/meetingBrief'

/** '할 일로 만들기': '회의 제목 후속' 과 회의록 링크(linkwork://note/{회의 id})로 빠른 추가 팝오버를 연다 */
export function openMeetingTodo(meeting: { id: number; title: string }): void {
  useQuickAddStore.getState().open(meetingTodoPrefill(meeting))
}

// 요약 완료 회의를 빠르게 훑는 간소화 문서로 보여준다(결론·결정·할 일·미결 질문·다룬 주제).
// 주제별 상세 요약·근거 시각·전사·편집은 녹음 뷰가 맡는다.
export default function MeetingNoteDoc(): React.ReactNode {
  const { detail, selectedId } = useMeetingNotesStore()
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setCopied(false)
  }, [selectedId])

  if (!detail || detail.meeting.id !== selectedId) {
    return <EmptyState>불러오는 중…</EmptyState>
  }

  const { meeting, summary, attendees } = detail

  const meta = [
    meeting.started_at.slice(0, 16),
    formatDuration(meeting.duration_ms),
    attendees.length > 0 ? `참석: ${attendees.map((a) => a.name).join(', ')}` : null
  ]
    .filter(Boolean)
    .join(' · ')
  const body = summary ? buildMeetingBriefBody(summary) : ''

  // 복사는 화면에 보이는 간소화 문서를, 내보내기는 전사까지 든 전체 문서를 쓴다
  const copyBrief = async (): Promise<void> => {
    await navigator.clipboard.writeText(buildMeetingBriefMarkdown(meeting.title, meta, summary))
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const exportMarkdown = async (): Promise<void> => {
    const md = await window.api.meetingNotes.markdown(meeting.id)
    await window.api.export.saveMarkdown(md, `${meeting.title}.md`)
  }

  const openInRecordings = (): void => {
    useRecordingStore.getState().openMeeting(meeting.id)
    useNavigationStore.getState().setView('recordings')
  }

  return (
    <article className="max-w-3xl mx-auto px-8 py-6">
      <div className="flex justify-end gap-1.5 mb-4">
        <button type="button" onClick={copyBrief} className={`px-3 py-1.5 text-xs ${button.subtle}`}>
          {copied ? '복사됨' : '요약 복사'}
        </button>
        <button type="button" onClick={exportMarkdown} className={`px-3 py-1.5 text-xs ${button.subtle}`}>
          전체 .md 내보내기
        </button>
        <button type="button" onClick={openInRecordings} className={`px-3 py-1.5 text-xs ${button.subtle}`}>
          녹음에서 열기
        </button>
        <button type="button" onClick={() => openMeetingTodo(meeting)} className={`px-3 py-1.5 text-xs ${button.subtle}`}>
          할 일로 만들기
        </button>
      </div>

      <h1 className="text-2xl font-bold text-gray-900">{meeting.title}</h1>
      <p className="mt-1 text-xs text-gray-400">{meta}</p>

      {body ? (
        <MarkdownContent
          content={body}
          // 체크박스 항목은 목록 점을 빼 표식이 겹치지 않게 한다
          className="mt-2 [&_h2]:mt-6 [&_h2]:mb-2 [&_h2]:text-base [&_h2]:font-semibold [&_ul]:space-y-1 [&_li:has(>input)]:list-none [&_li:has(>input)]:-ml-5"
        />
      ) : (
        <EmptyState>요약이 없습니다</EmptyState>
      )}

      <p className="mt-8 border-t border-gray-100 pt-4 text-xs text-gray-400">
        주제별 상세 요약과 전사 전문은{' '}
        <button type="button" onClick={openInRecordings} className="text-blue-600 hover:underline">
          녹음에서 열기
        </button>
        로 봅니다.
      </p>
    </article>
  )
}
