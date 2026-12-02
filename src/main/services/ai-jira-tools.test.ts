import { describe, expect, it } from 'vitest'
import { COMMENT_MAX_CHARS, DESCRIPTION_MAX_CHARS, MAX_COMMENTS, toAiIssueDetail, toAiIssueRow } from './ai-jira-tools'
import type { JiraIssueDetail } from './jira'

function adf(text: string): unknown {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }
}

function detail(overrides: Partial<JiraIssueDetail> = {}): JiraIssueDetail {
  return {
    key: 'PROJ-1',
    summary: '토큰 갱신',
    issueType: '작업',
    level: 'standard',
    status: '진행 중',
    statusCategory: 'indeterminate',
    priority: null,
    parentKey: 'PROJ-0',
    parentSummary: '로그인 에픽',
    assigneeAccountId: 'acc',
    assigneeName: '담당자',
    duedate: null,
    updated: '2026-12-01T00:00:00.000+0900',
    resolvedAt: null,
    labels: [],
    description: adf('본문'),
    fixVersions: [{ id: '1', name: '4.180.0' }],
    attachments: [],
    issueLinks: [],
    reporterName: '보고자',
    created: null,
    comments: [],
    commentTotal: 0,
    ...overrides
  }
}

describe('toAiIssueDetail', () => {
  it('ADF 본문과 댓글을 평문으로 바꾸고 URL·상위 티켓을 붙인다', () => {
    const out = toAiIssueDetail(
      detail({ comments: [{ author: 'A', created: '2026-12-01', body: adf('댓글') }], commentTotal: 1 }),
      'https://acme.atlassian.net/browse/PROJ-1'
    )
    expect(out.description).toBe('본문')
    expect(out.url).toBe('https://acme.atlassian.net/browse/PROJ-1')
    expect(out.parent).toEqual({ key: 'PROJ-0', summary: '로그인 에픽' })
    expect(out.fixVersions).toEqual(['4.180.0'])
    expect(out.comments).toEqual([{ author: 'A', created: '2026-12-01', body: '댓글' }])
    expect(out).not.toHaveProperty('commentsNotice')
  })

  it('긴 본문·댓글을 자르고 최근 댓글만 남긴다', () => {
    const comments = Array.from({ length: MAX_COMMENTS + 3 }, (_, i) => ({
      author: `u${i}`,
      created: null,
      body: adf('c'.repeat(COMMENT_MAX_CHARS + 10))
    }))
    const out = toAiIssueDetail(
      detail({ description: adf('d'.repeat(DESCRIPTION_MAX_CHARS + 10)), comments, commentTotal: 20 }),
      null
    )
    expect((out.description as string).endsWith('…(생략)')).toBe(true)
    const outComments = out.comments as { author: string; body: string }[]
    expect(outComments).toHaveLength(MAX_COMMENTS)
    expect(outComments[0].author).toBe('u3')
    expect(outComments[0].body.length).toBe(COMMENT_MAX_CHARS + '…(생략)'.length)
    expect(out.commentsNotice).toContain('20개 중 최근 10개')
  })
})

describe('toAiIssueRow', () => {
  it('본문 없이 목록 필드만 남긴다', () => {
    const row = toAiIssueRow(detail())
    expect(row).toEqual({
      key: 'PROJ-1',
      summary: '토큰 갱신',
      type: '작업',
      status: '진행 중',
      assignee: '담당자',
      parentKey: 'PROJ-0',
      duedate: null,
      updated: '2026-12-01T00:00:00.000+0900',
      fixVersions: ['4.180.0']
    })
  })
})
