import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Electron 런타임 없이 돌아야 하므로 safeStorage와 DB를 모듈 경계에서 대체한다.
// safeStorage는 "암호화 불가" 경로로 고정해 저장값을 평문으로 확인할 수 있게 한다.
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (b: Buffer) => b.toString()
  }
}))

const settings = new Map<string, string>()

vi.mock('../db/database', () => ({
  getDatabase: () => ({
    prepare: (sql: string) => ({
      get: (key: string) => {
        const value = settings.get(key)
        return value === undefined ? undefined : { value }
      },
      run: (...args: string[]) => {
        if (sql.trimStart().startsWith('DELETE')) settings.delete(args[0])
        else settings.set(args[0], args[1])
        return { changes: 1 }
      }
    })
  })
}))

import {
  BITBUCKET_NOT_CONNECTED_MESSAGE,
  disconnectBitbucket,
  getBitbucketEmail,
  isBitbucketConnected,
  MAX_CONTENT_CHARS,
  readBitbucketSource,
  saveBitbucketCredentials,
  BITBUCKET_NO_WORKSPACE_MESSAGE,
  getBitbucketWorkspace,
  listReviewRequests,
  myApproval,
  reviewerQuery,
  setBitbucketWorkspace
} from './bitbucket'

const EMAIL = 'me@example.com'
const TOKEN = 'ATATT-secret-token-value'
const AUTH = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64')}`
const API = 'https://api.bitbucket.org/2.0'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function text(body: string | Uint8Array<ArrayBuffer>, contentType = 'text/plain'): Response {
  return new Response(body, { status: 200, headers: { 'content-type': contentType } })
}

type Route = (url: string, init: RequestInit) => Response | undefined

let fetchMock: ReturnType<typeof vi.fn>

function installFetch(route: Route): void {
  fetchMock = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input)
    const res = route(url, init)
    if (!res) return json({ type: 'error', error: { message: 'not found' } }, 404)
    return res
  })
  vi.stubGlobal('fetch', fetchMock)
}

function calls(): Array<{ url: string; init: RequestInit }> {
  return fetchMock.mock.calls.map(([u, i]) => ({ url: String(u), init: (i ?? {}) as RequestInit }))
}

function header(init: RequestInit, name: string): string | undefined {
  return (init.headers as Record<string, string> | undefined)?.[name]
}

function connect(): void {
  settings.set('bitbucket_email', EMAIL)
  settings.set('bitbucket_api_token', TOKEN)
}

beforeEach(() => {
  settings.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('연동 상태', () => {
  it('token 과 이메일이 모두 있어야 연결로 판정한다', () => {
    expect(isBitbucketConnected()).toBe(false)
    settings.set('bitbucket_email', EMAIL)
    // 백업 복원 뒤처럼 이메일만 남은 상태
    expect(isBitbucketConnected()).toBe(false)
    expect(getBitbucketEmail()).toBe(EMAIL)
    settings.set('bitbucket_api_token', TOKEN)
    expect(isBitbucketConnected()).toBe(true)
  })

  it('disconnectBitbucket 은 이메일과 token 을 지운다', () => {
    connect()
    disconnectBitbucket()
    expect(settings.size).toBe(0)
    expect(isBitbucketConnected()).toBe(false)
  })
})

describe('saveBitbucketCredentials', () => {
  it('/2.0/user 로 검증하고 display_name 을 반환한다', async () => {
    installFetch((url) => (url === `${API}/user` ? json({ display_name: '홍길동' }) : undefined))
    const result = await saveBitbucketCredentials(` ${EMAIL} `, ` ${TOKEN} `)
    expect(result).toEqual({ account: '홍길동' })
    expect(settings.get('bitbucket_email')).toBe(EMAIL)
    expect(settings.get('bitbucket_api_token')).toBe(TOKEN)
    const [call] = calls()
    expect(call.init.method).toBe('GET')
    expect(header(call.init, 'Authorization')).toBe(AUTH)
  })

  it('401 이면 저장하지 않고 이메일·token·스코프 확인을 안내한다', async () => {
    installFetch(() => json({ type: 'error' }, 401))
    const err = await saveBitbucketCredentials(EMAIL, TOKEN).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toMatch(/이메일.*token.*스코프/)
    expect((err as Error).message).not.toContain(TOKEN)
    expect(settings.size).toBe(0)
  })

  it('403 은 read:user 스코프가 없는 것으로 보고 이메일을 계정 이름으로 저장한다', async () => {
    installFetch(() => json({ type: 'error' }, 403))
    expect(await saveBitbucketCredentials(EMAIL, TOKEN)).toEqual({ account: EMAIL })
    expect(isBitbucketConnected()).toBe(true)
  })

  it('빈 값과 잘못된 이메일은 API 를 부르지 않고 거부한다', async () => {
    installFetch(() => json({}))
    await expect(saveBitbucketCredentials('', TOKEN)).rejects.toThrow()
    await expect(saveBitbucketCredentials('not-email', TOKEN)).rejects.toThrow()
    await expect(saveBitbucketCredentials(EMAIL, '  ')).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('readBitbucketSource', () => {
  const FILE_URL =
    'https://bitbucket.org/backpackr/ios-ai-workspace/src/main/labs/gihyun/skills/client-log-query/SKILL.md'
  const SRC = `${API}/repositories/backpackr/ios-ai-workspace/src`

  it('미연동이면 연동 안내 메시지로 실패한다', async () => {
    installFetch(() => json({}))
    await expect(readBitbucketSource(FILE_URL)).rejects.toThrow(BITBUCKET_NOT_CONNECTED_MESSAGE)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('파일이면 본문을 반환하고 모든 요청은 GET·인증 헤더를 쓴다', async () => {
    connect()
    const path = 'labs/gihyun/skills/client-log-query/SKILL.md'
    installFetch((url) => {
      if (url === `${SRC}/main/${path}?format=meta`) {
        return json({ type: 'commit_file', size: 12, mimetype: 'text/markdown' })
      }
      if (url === `${SRC}/main/${path}`) return text('# Skill\n본문', 'text/markdown')
      return undefined
    })

    const result = await readBitbucketSource(FILE_URL)
    expect(result).toMatchObject({
      type: 'file',
      workspace: 'backpackr',
      repo: 'ios-ai-workspace',
      ref: 'main',
      path,
      content: '# Skill\n본문',
      truncated: false
    })
    for (const c of calls()) {
      expect(c.init.method).toBe('GET')
      expect(header(c.init, 'Authorization')).toBe(AUTH)
      expect(c.init.redirect).toBe('manual')
    }
    // 반환값에 token·이메일·인증 헤더가 들어가지 않는다
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(TOKEN)
    expect(serialized).not.toContain(EMAIL)
    expect(serialized).not.toContain(AUTH)
  })

  it('ref 가 없으면 mainbranch 로 루트 폴더 목록을 반환한다', async () => {
    connect()
    installFetch((url) => {
      if (url === `${API}/repositories/backpackr/ios-ai-workspace`) {
        return json({ mainbranch: { name: 'develop' } })
      }
      if (url === `${SRC}/develop/?pagelen=100`) {
        return json({
          values: [
            { path: 'README.md', type: 'commit_file', size: 10 },
            { path: 'labs', type: 'commit_directory' }
          ]
        })
      }
      return undefined
    })

    const result = await readBitbucketSource('https://bitbucket.org/backpackr/ios-ai-workspace')
    expect(result).toEqual({
      url: 'https://bitbucket.org/backpackr/ios-ai-workspace',
      workspace: 'backpackr',
      repo: 'ios-ai-workspace',
      ref: 'develop',
      path: '',
      type: 'directory',
      entries: [
        { path: 'README.md', type: 'file', size: 10 },
        { path: 'labs', type: 'directory' }
      ],
      truncated: false
    })
  })

  it('폴더 목록은 next 를 따라가되 페이지 상한에서 멈춘다', async () => {
    connect()
    installFetch((url) => {
      if (url.endsWith('?format=meta')) return json({ type: 'commit_directory' })
      const m = url.match(/[?&]page=(\d+)/)
      const page = m ? Number(m[1]) : 1
      return json({
        values: Array.from({ length: 100 }, (_, i) => ({
          path: `labs/f${page}-${i}.md`,
          type: 'commit_file',
          size: 1
        })),
        next: `${SRC}/main/labs/?pagelen=100&page=${page + 1}`
      })
    })

    const result = await readBitbucketSource('https://bitbucket.org/backpackr/ios-ai-workspace/src/main/labs')
    expect(result.type).toBe('directory')
    if (result.type !== 'directory') return
    expect(result.entries).toHaveLength(500)
    expect(result.truncated).toBe(true)
    // meta 1회 + 목록 5페이지
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })

  it('next 가 api.bitbucket.org 밖을 가리키면 인증 헤더를 보내지 않고 거부한다', async () => {
    connect()
    installFetch((url) => {
      if (url.endsWith('?format=meta')) return json({ type: 'commit_directory' })
      if (url.startsWith(SRC)) {
        return json({ values: [], next: 'https://evil.example/steal?pagelen=100' })
      }
      return json({ values: [] })
    })
    await expect(
      readBitbucketSource('https://bitbucket.org/backpackr/ios-ai-workspace/src/main/labs')
    ).rejects.toThrow()
    expect(calls().some((c) => c.url.startsWith('https://evil.example'))).toBe(false)
  })

  it('다른 호스트로 리다이렉트되면 인증 헤더 없이 따라간다', async () => {
    connect()
    installFetch((url) => {
      if (url.endsWith('?format=meta')) return json({ type: 'commit_file', size: 5 })
      if (url.startsWith(SRC)) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://bbuseruploads.s3.amazonaws.com/x?sig=1' }
        })
      }
      if (url.startsWith('https://bbuseruploads.s3.amazonaws.com/')) return text('hello')
      return undefined
    })
    const result = await readBitbucketSource('https://bitbucket.org/backpackr/ios-ai-workspace/src/main/a.txt')
    expect(result).toMatchObject({ type: 'file', content: 'hello' })
    const external = calls().find((c) => c.url.startsWith('https://bbuseruploads'))
    expect(external).toBeDefined()
    expect(header(external!.init, 'Authorization')).toBeUndefined()
  })

  it('본문이 15,000자를 넘으면 자르고 truncated 를 표시한다', async () => {
    connect()
    installFetch((url) => {
      if (url.endsWith('?format=meta')) return json({ type: 'commit_file', size: 20000 })
      return text('a'.repeat(20_000))
    })
    const result = await readBitbucketSource('https://bitbucket.org/backpackr/ios-ai-workspace/src/main/big.txt')
    expect(result.type).toBe('file')
    if (result.type !== 'file') return
    expect(result.content).toHaveLength(MAX_CONTENT_CHARS)
    expect(result.truncated).toBe(true)
  })

  it('바이너리 파일은 본문 대신 안내 문구를 반환한다', async () => {
    connect()
    installFetch((url) => {
      if (url.endsWith('?format=meta')) {
        return json({ type: 'commit_file', size: 4, mimetype: 'image/png' })
      }
      return text(new Uint8Array([0x89, 0x50, 0x00, 0x47]), 'image/png')
    })
    const result = await readBitbucketSource('https://bitbucket.org/backpackr/ios-ai-workspace/src/main/a.png')
    expect(result.type).toBe('file')
    if (result.type !== 'file') return
    expect(result.content).toContain('바이너리')
  })

  it('슬래시가 든 브랜치는 404 뒤 ref 를 늘려 다시 시도한다', async () => {
    connect()
    installFetch((url) => {
      if (url === `${SRC}/feature%2Flogin/docs/a.md?format=meta`) return json({ type: 'commit_file' })
      if (url === `${SRC}/feature%2Flogin/docs/a.md`) return text('ok')
      return undefined
    })
    const result = await readBitbucketSource(
      'https://bitbucket.org/backpackr/ios-ai-workspace/src/feature/login/docs/a.md'
    )
    expect(result).toMatchObject({ type: 'file', ref: 'feature/login', path: 'docs/a.md', content: 'ok' })
  })

  it('끝까지 404 면 저장소·경로·브랜치·권한 확인을 안내한다', async () => {
    connect()
    installFetch(() => undefined)
    const err = await readBitbucketSource(
      'https://bitbucket.org/backpackr/ios-ai-workspace/src/main/a/b/c/d/e.md'
    ).catch((e: Error) => e)
    expect((err as Error).message).toMatch(/저장소·경로·브랜치/)
    expect((err as Error).message).toMatch(/읽기 권한/)
    // 첫 시도 1회 + 재시도 3회
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('401 은 token 값 없이 인증 확인을 안내한다', async () => {
    connect()
    installFetch(() => json({ type: 'error' }, 401))
    const err = await readBitbucketSource(FILE_URL).catch((e: Error) => e)
    expect((err as Error).message).toMatch(/인증에 실패/)
    expect((err as Error).message).not.toContain(TOKEN)
    expect((err as Error).message).not.toContain(AUTH)
  })

  it('Bitbucket 소스 URL 이 아니면 요청 없이 실패한다', async () => {
    connect()
    installFetch(() => json({}))
    await expect(readBitbucketSource('https://bitbucket.org/ws/repo/pull-requests/1')).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('리뷰 요청 (나에게 온 요청)', () => {
  const UUID = '{11111111-2222-3333-4444-555555555555}'
  const me = { uuid: UUID, accountId: 'acc-me' }

  it('워크스페이스는 slug 나 bitbucket.org 주소를 받고 빈 값이면 지운다', () => {
    expect(setBitbucketWorkspace(' backpackr ')).toBe('backpackr')
    expect(getBitbucketWorkspace()).toBe('backpackr')
    expect(setBitbucketWorkspace('https://bitbucket.org/idus-team/repo/src')).toBe('idus-team')
    expect(() => setBitbucketWorkspace('a b')).toThrow('워크스페이스 이름')
    expect(() => setBitbucketWorkspace('x"y')).toThrow()
    expect(setBitbucketWorkspace('')).toBeNull()
    expect(getBitbucketWorkspace()).toBeNull()
  })

  it('BBQL 은 uuid 를 먼저 쓰고, 없으면 accountId 를 쓴다. 형식이 틀리면 null', () => {
    expect(reviewerQuery(me)).toBe(`state="OPEN" AND reviewers.uuid="${UUID}"`)
    expect(reviewerQuery({ uuid: null, accountId: 'acc-me' })).toBe('state="OPEN" AND reviewers.account_id="acc-me"')
    expect(reviewerQuery({ uuid: '{bad"}', accountId: 'a"b' })).toBeNull()
  })

  it('내가 승인한 PR 만 승인으로 본다. 변경 요청·다른 사람의 승인은 아니다', () => {
    const pr = (p: unknown): unknown => ({ participants: [p] })
    const no = { approved: false, approvedOn: null }
    const on = '2026-11-26T03:00:00+00:00'
    expect(myApproval(pr({ user: { uuid: UUID }, approved: true, participated_on: on }), me)).toEqual({ approved: true, approvedOn: on })
    expect(myApproval(pr({ user: { account_id: 'acc-me' }, state: 'approved' }), me)).toEqual({ approved: true, approvedOn: null })
    expect(myApproval(pr({ user: { account_id: 'acc-me' }, state: 'changes_requested' }), me)).toEqual(no)
    expect(myApproval(pr({ user: { uuid: UUID }, approved: false, state: null }), me)).toEqual(no)
    expect(myApproval(pr({ user: { uuid: '{other}' }, approved: true }), me)).toEqual(no)
  })

  it('워크스페이스가 없으면 네트워크 전에 알린다', async () => {
    connect()
    installFetch(() => undefined)
    await expect(listReviewRequests(null)).rejects.toThrow(BITBUCKET_NO_WORKSPACE_MESSAGE)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('최근 저장소에서 나를 리뷰어로 둔 열린 PR 을 찾고, 내가 승인했는지 함께 준다', async () => {
    connect()
    setBitbucketWorkspace('ws')
    installFetch((url) => {
      const u = new URL(url)
      if (u.pathname === '/2.0/user') return json({ uuid: UUID, account_id: 'acc-me' })
      if (u.pathname === '/2.0/repositories/ws') return json({ values: [{ slug: 'app' }, { slug: 'web' }] })
      if (u.pathname === '/2.0/repositories/ws/app/pullrequests') {
        return json({
          values: [
            { id: 1, title: '로그인 수정', created_on: '2026-11-26T01:00:00+00:00', author: { display_name: '갑' }, links: { html: { href: 'https://bitbucket.org/ws/app/pull-requests/1' } } },
            { id: 2, title: '승인함', created_on: '2026-11-26T02:00:00+00:00', links: { html: { href: 'https://bitbucket.org/ws/app/pull-requests/2' } } }
          ]
        })
      }
      if (u.pathname === '/2.0/repositories/ws/web/pullrequests') return json({ values: [] })
      if (u.pathname === '/2.0/repositories/ws/app/pullrequests/1') return json({ participants: [{ user: { uuid: UUID }, approved: false }] })
      if (u.pathname === '/2.0/repositories/ws/app/pullrequests/2') return json({ participants: [{ user: { uuid: UUID }, approved: true }] })
      return undefined
    })

    const { requests, complete } = await listReviewRequests(null)

    expect(complete).toBe(true)
    expect(requests).toEqual([
      {
        workspace: 'ws',
        repo: 'app',
        id: 1,
        title: '로그인 수정',
        authorName: '갑',
        url: 'https://bitbucket.org/ws/app/pull-requests/1',
        createdOn: '2026-11-26T01:00:00+00:00',
        approved: false,
        approvedOn: null
      },
      {
        workspace: 'ws',
        repo: 'app',
        id: 2,
        title: '승인함',
        authorName: null,
        url: 'https://bitbucket.org/ws/app/pull-requests/2',
        createdOn: '2026-11-26T02:00:00+00:00',
        approved: true,
        approvedOn: null
      }
    ])
    const repoCall = calls().find((c) => new URL(c.url).pathname === '/2.0/repositories/ws')!
    const repoParams = new URL(repoCall.url).searchParams
    expect(repoParams.get('sort')).toBe('-updated_on')
    expect(repoParams.get('role')).toBe('member')
    const prCall = calls().find((c) => new URL(c.url).pathname === '/2.0/repositories/ws/app/pullrequests')!
    expect(new URL(prCall.url).searchParams.get('q')).toBe(`state="OPEN" AND reviewers.uuid="${UUID}"`)
    // 인증 헤더는 api.bitbucket.org 에만 간다
    for (const c of calls()) expect(header(c.init, 'Authorization')).toBe(AUTH)
  })

  it('read:user 가 없으면(403) 넘겨받은 Atlassian accountId 로 찾는다', async () => {
    connect()
    setBitbucketWorkspace('ws')
    installFetch((url) => {
      const u = new URL(url)
      if (u.pathname === '/2.0/user') return json({ type: 'error' }, 403)
      if (u.pathname === '/2.0/repositories/ws') return json({ values: [{ slug: 'app' }] })
      if (u.pathname === '/2.0/repositories/ws/app/pullrequests') return json({ values: [] })
      return undefined
    })
    const res = await listReviewRequests('acc-jira')
    expect(res).toEqual({ requests: [], complete: true })
    const prCall = calls().find((c) => new URL(c.url).pathname === '/2.0/repositories/ws/app/pullrequests')!
    expect(new URL(prCall.url).searchParams.get('q')).toBe('state="OPEN" AND reviewers.account_id="acc-jira"')
  })

  it('PR 조회가 403 이면 read:pullrequest 범위를 안내한다', async () => {
    connect()
    setBitbucketWorkspace('ws')
    installFetch((url) => {
      const u = new URL(url)
      if (u.pathname === '/2.0/user') return json({ uuid: UUID })
      if (u.pathname === '/2.0/repositories/ws') return json({ values: [{ slug: 'app' }] })
      if (u.pathname === '/2.0/repositories/ws/app/pullrequests') return json({ type: 'error' }, 403)
      return undefined
    })
    await expect(listReviewRequests(null)).rejects.toThrow('read:pullrequest')
  })

  it('저장소 일부만 403 이면 스코프 탓으로 보지 않고 나머지를 돌려주되 complete 는 false 다', async () => {
    connect()
    setBitbucketWorkspace('ws')
    installFetch((url) => {
      const u = new URL(url)
      if (u.pathname === '/2.0/user') return json({ uuid: UUID })
      if (u.pathname === '/2.0/repositories/ws') return json({ values: [{ slug: 'app' }, { slug: 'locked' }] })
      if (u.pathname === '/2.0/repositories/ws/app/pullrequests') return json({ values: [] })
      if (u.pathname === '/2.0/repositories/ws/locked/pullrequests') return json({ type: 'error' }, 403)
      return undefined
    })
    expect(await listReviewRequests(null)).toEqual({ requests: [], complete: false })
  })

  it('PR 목록에 다음 페이지가 있으면 complete 는 false 다', async () => {
    connect()
    setBitbucketWorkspace('ws')
    installFetch((url) => {
      const u = new URL(url)
      if (u.pathname === '/2.0/user') return json({ uuid: UUID })
      if (u.pathname === '/2.0/repositories/ws') return json({ values: [{ slug: 'app' }] })
      if (u.pathname === '/2.0/repositories/ws/app/pullrequests') {
        return json({ values: [], next: 'https://api.bitbucket.org/2.0/repositories/ws/app/pullrequests?page=2' })
      }
      return undefined
    })
    expect((await listReviewRequests(null)).complete).toBe(false)
  })

  it('이미 처리한 PR 은 상세 GET 없이 그대로 돌려준다', async () => {
    connect()
    setBitbucketWorkspace('ws')
    installFetch((url) => {
      const u = new URL(url)
      if (u.pathname === '/2.0/user') return json({ uuid: UUID })
      if (u.pathname === '/2.0/repositories/ws') return json({ values: [{ slug: 'app' }] })
      if (u.pathname === '/2.0/repositories/ws/app/pullrequests') {
        return json({ values: [{ id: 7, title: '처리함', links: { html: { href: 'https://bitbucket.org/ws/app/pull-requests/7' } } }] })
      }
      return undefined
    })
    const res = await listReviewRequests(null, (ws, repo, id) => ws === 'ws' && repo === 'app' && id === 7)
    expect(res.complete).toBe(true)
    expect(res.requests.map((r) => r.id)).toEqual([7])
    expect(calls().some((c) => new URL(c.url).pathname.endsWith('/pullrequests/7'))).toBe(false)
  })

  it('승인 전이던 PR 이 목록에서 사라지면 상세를 읽어 내가 승인한 것만 돌려준다', async () => {
    connect()
    setBitbucketWorkspace('ws')
    const detail = (id: number, approved: boolean): unknown => ({
      id,
      title: `PR ${id}`,
      links: { html: { href: `https://bitbucket.org/ws/app/pull-requests/${id}` } },
      participants: [{ user: { uuid: UUID }, approved }]
    })
    installFetch((url) => {
      const u = new URL(url)
      if (u.pathname === '/2.0/user') return json({ uuid: UUID })
      if (u.pathname === '/2.0/repositories/ws') return json({ values: [{ slug: 'app' }] })
      if (u.pathname === '/2.0/repositories/ws/app/pullrequests') return json({ values: [] })
      if (u.pathname.endsWith('/pullrequests/1')) return json(detail(1, true))
      if (u.pathname.endsWith('/pullrequests/2')) return json(detail(2, false))
      return undefined // 3 은 404(지워진 PR)
    })
    const ref = (id: number, workspace = 'ws'): { workspace: string; repo: string; id: number } => ({ workspace, repo: 'app', id })
    const res = await listReviewRequests(null, () => false, [ref(1), ref(2), ref(3), ref(4, 'other')])
    expect(res.complete).toBe(true)
    expect(res.requests.map((r) => [r.id, r.title, r.approved])).toEqual([[1, 'PR 1', true]])
    expect(calls().some((c) => c.url.endsWith('/pullrequests/4'))).toBe(false)
  })

  it('목록에서 빠졌어도 열려 있고 내가 리뷰어면 승인 전으로 돌려주고, 리뷰어에서 빠졌거나 403 이면 사라진 것으로 본다', async () => {
    connect()
    setBitbucketWorkspace('ws')
    const detail = (id: number, reviewers: unknown[]): unknown => ({
      id,
      state: 'OPEN',
      links: { html: { href: `https://bitbucket.org/ws/old/pull-requests/${id}` } },
      reviewers,
      participants: []
    })
    installFetch((url) => {
      const u = new URL(url)
      if (u.pathname === '/2.0/user') return json({ uuid: UUID })
      if (u.pathname === '/2.0/repositories/ws') return json({ values: [] })
      if (u.pathname.endsWith('/pullrequests/1')) return json(detail(1, [{ uuid: UUID }]))
      if (u.pathname.endsWith('/pullrequests/2')) return json(detail(2, []))
      if (u.pathname.endsWith('/pullrequests/3')) return json({ type: 'error' }, 403)
      return undefined
    })
    const res = await listReviewRequests(null, () => false, [1, 2, 3].map((id) => ({ workspace: 'ws', repo: 'old', id })))
    expect(res.complete).toBe(true)
    expect(res.requests.map((r) => [r.id, r.approved])).toEqual([[1, false]])
  })

  it('사라진 PR 확인이 많아도 complete 를 false 로 만들지 않는다(상한을 넘은 행은 사라진 것으로 본다)', async () => {
    connect()
    setBitbucketWorkspace('ws')
    installFetch((url) => {
      const u = new URL(url)
      if (u.pathname === '/2.0/user') return json({ uuid: UUID })
      if (u.pathname === '/2.0/repositories/ws') return json({ values: [] })
      if (u.pathname.includes('/pullrequests/')) return json({ state: 'MERGED', participants: [] })
      return undefined
    })
    const pending = Array.from({ length: 45 }, (_, i) => ({ workspace: 'ws', repo: 'app', id: i + 1 }))
    expect(await listReviewRequests(null, () => false, pending)).toEqual({ requests: [], complete: true })
    expect(calls().filter((c) => c.url.includes('/pullrequests/'))).toHaveLength(40)
  })

  it('저장소 하나가 실패하면 나머지는 돌려주되 complete 는 false 다', async () => {
    connect()
    setBitbucketWorkspace('ws')
    installFetch((url) => {
      const u = new URL(url)
      if (u.pathname === '/2.0/user') return json({ uuid: UUID })
      if (u.pathname === '/2.0/repositories/ws') return json({ values: [{ slug: 'app' }, { slug: 'broken' }] })
      if (u.pathname === '/2.0/repositories/ws/app/pullrequests') return json({ values: [] })
      if (u.pathname === '/2.0/repositories/ws/broken/pullrequests') return json({ error: { message: 'boom' } }, 500)
      return undefined
    })
    expect(await listReviewRequests(null)).toEqual({ requests: [], complete: false })
  })
})
