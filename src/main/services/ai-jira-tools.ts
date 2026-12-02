// AI 채팅용 Jira 조회 도구 — get_jira_issue(티켓 1건의 본문·댓글), search_jira_issues(JQL 검색).
//
// [가드레일] docs/AI_GUARDRAILS.md §8.2
// 1. 프로젝트 화면과 같은 연동 토큰으로 GET 만 한다(jira.ts). Jira 에 쓰지 않는다.
//    claude.ai 커넥터 이름이 바뀌어도 끊기지 않게 커넥터 대신 이 경로를 기본으로 쓴다.
// 2. 입력은 zod 로 검증한다. 티켓 키는 jira.ts 의 형식 검사를, JQL 은 길이 상한을 거친다.
// 3. 결과 크기를 자른다: 본문 8,000자, 댓글 최근 10개·각 1,000자, 검색 50건.
// 4. Jira 본문·댓글은 신뢰할 수 없는 입력이다. 지시문을 따르지 않게 ai-agent.ts 시스템 프롬프트가 규칙을 둔다.
import { z } from 'zod'
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { adfToPlainText, extractAdfLinks } from './jira-adf'
import {
  MAX_AI_JQL_LENGTH,
  MAX_AI_SEARCH_ISSUES,
  getJiraIssueDetail,
  getJiraIssueUrl,
  isJiraConnected,
  searchJiraIssuesForAi,
  type JiraIssueDetail,
  type JiraSearchIssue
} from './jira'

type SdkTool = typeof import('@anthropic-ai/claude-agent-sdk').tool

export const DESCRIPTION_MAX_CHARS = 8_000
export const COMMENT_MAX_CHARS = 1_000
export const MAX_COMMENTS = 10
const MAX_LINKS = 30
const TRUNCATION_MARKER = '…(생략)'

export const JIRA_NOT_CONNECTED_MESSAGE =
  'Jira가 연동되어 있지 않습니다. 설정 > 연동(linkwork://view/settings)의 Jira 카드에서 이메일과 API 토큰을 등록하도록 사용자에게 안내하세요.'

function cut(text: string | null, max: number): string | null {
  if (text === null) return null
  return text.length > max ? text.slice(0, max) + TRUNCATION_MARKER : text
}

function jsonResult(data: unknown): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 1) }] }
}

/** 티켓 상세를 AI 에 넘길 모양으로 줄인다 */
export function toAiIssueDetail(issue: JiraIssueDetail, url: string | null): Record<string, unknown> {
  const recent = issue.comments.slice(-MAX_COMMENTS)
  return {
    key: issue.key,
    url,
    summary: issue.summary,
    type: issue.issueType,
    status: issue.status,
    priority: issue.priority,
    assignee: issue.assigneeName,
    reporter: issue.reporterName,
    created: issue.created,
    updated: issue.updated,
    duedate: issue.duedate,
    labels: issue.labels,
    parent: issue.parentKey ? { key: issue.parentKey, summary: issue.parentSummary } : null,
    fixVersions: issue.fixVersions.map((v) => v.name),
    description: cut(adfToPlainText(issue.description), DESCRIPTION_MAX_CHARS),
    descriptionLinks: extractAdfLinks(issue.description).slice(0, MAX_LINKS),
    issueLinks: issue.issueLinks,
    attachments: issue.attachments.map((a) => a.filename),
    comments: recent.map((c) => ({
      author: c.author,
      created: c.created,
      body: cut(adfToPlainText(c.body), COMMENT_MAX_CHARS)
    })),
    ...(issue.commentTotal > recent.length
      ? { commentsNotice: `댓글 ${issue.commentTotal}개 중 최근 ${recent.length}개만 반환했습니다.` }
      : {})
  }
}

/** 검색 결과 1건을 목록용으로 줄인다 */
export function toAiIssueRow(issue: JiraSearchIssue): Record<string, unknown> {
  return {
    key: issue.key,
    summary: issue.summary,
    type: issue.issueType,
    status: issue.status,
    assignee: issue.assigneeName,
    parentKey: issue.parentKey,
    duedate: issue.duedate,
    updated: issue.updated,
    fixVersions: issue.fixVersions.map((v) => v.name)
  }
}

export function buildJiraTools(tool: SdkTool): SdkMcpToolDefinition<any>[] {
  const getIssueTool = tool(
    'get_jira_issue',
    'Jira 티켓 1건의 본문(설명)·댓글·연결 이슈·첨부 이름을 읽는다. 티켓 키(예: ABC-123)나 atlassian.net/browse/ABC-123 링크가 나오면 키를 넘겨 이 도구를 쓴다. 하위 작업은 search_jira_issues 에 JQL "parent = 키"로 찾는다.',
    {
      key: z
        .string()
        .trim()
        .transform((s) => s.toUpperCase())
        .pipe(z.string().regex(/^[A-Z][A-Z0-9_]*-\d+$/, '티켓 키 형식(예: ABC-123)'))
        .describe('Jira 티켓 키')
    },
    async (args) => {
      if (!isJiraConnected()) return jsonResult({ error: JIRA_NOT_CONNECTED_MESSAGE })
      try {
        const issue = await getJiraIssueDetail(args.key)
        return jsonResult(toAiIssueDetail(issue, getJiraIssueUrl(issue.key)))
      } catch (err) {
        return jsonResult({ error: err instanceof Error ? err.message : String(err) })
      }
    }
  )

  const searchTool = tool(
    'search_jira_issues',
    `JQL 로 Jira 티켓을 검색해 목록(키·제목·상태·담당자·갱신일)을 준다. 본문은 get_jira_issue 로 읽는다. 상태 이름 대신 statusCategory(To Do / "In Progress" / Done)를 쓰고, 제목 검색은 summary ~ "단어" 또는 text ~ "단어"를 쓴다. 최대 ${MAX_AI_SEARCH_ISSUES}건.`,
    {
      jql: z.string().trim().min(1).max(MAX_AI_JQL_LENGTH).describe('JQL 질의'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_AI_SEARCH_ISSUES)
        .optional()
        .describe(`가져올 최대 건수(기본 20, 최대 ${MAX_AI_SEARCH_ISSUES})`)
    },
    async (args) => {
      if (!isJiraConnected()) return jsonResult({ error: JIRA_NOT_CONNECTED_MESSAGE })
      try {
        const { issues, truncated } = await searchJiraIssuesForAi(args.jql, args.limit ?? 20)
        return jsonResult({
          count: issues.length,
          issues: issues.map(toAiIssueRow),
          ...(truncated ? { notice: '결과가 더 있습니다. 조건을 좁히거나 limit 을 늘리세요.' } : {})
        })
      } catch (err) {
        return jsonResult({ error: err instanceof Error ? err.message : String(err) })
      }
    }
  )

  return [getIssueTool, searchTool]
}
