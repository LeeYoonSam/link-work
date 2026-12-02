# 릴리스 노트 — Jira 릴리스 동기화 설계

Jira 릴리스(Version)를 가져와 그 릴리스에 묶인 작업 내용을 릴리스 노트로 보여준다.

- 관련 문서: [AI_GUARDRAILS.md](AI_GUARDRAILS.md) (외부 접근 8절)
- 관련 코드: `src/main/services/notion.ts` (외부 REST 연동 선례)

---

## 1. 범위

| 항목 | 결정 |
|------|------|
| 릴리스 노트 항목의 출처 | **Jira 단일 출처.** LinkWork 작업(`tasks`)은 릴리스 노트에 넣지 않는다 |
| 동기화 방식 | **변경분 동기화 + 전체 동기화.** 프로젝트 화면의 릴리스 탭을 열면 마지막 확인 이후 바뀐 이슈만 자동 반영한다(§4.7). 전체 동기화는 수동 버튼과 하루 1회 아침 자동 실행(설정으로 끔)이다. 아침 자동 실행은 비서 스케줄러의 틱이 부른다. 새 타이머·폴링은 없다 (§4.6) |
| 앱에서 문구 편집 | **없음 (순수 미러링).** 전체·개별 동기화는 항목 전체 교체, 변경분 동기화는 바뀐 이슈만 upsert·삭제 |
| 릴리스와 프로젝트의 관계 | **없음.** 릴리스 노트는 Jira 릴리스 하나당 한 행이며 프로젝트에 속하지 않는다 (§3) |
| AI 대화 | **조회 도구 2종만.** 쓰기 도구 없음 |

### 왜 이 범위인가

LinkWork 작업을 함께 출처로 삼으면 작업이 수정·삭제될 때 릴리스 노트를 어떻게 따라가게 할지,
사용자가 고친 문구를 자동 동기화가 덮어써도 되는지 같은 병합 규칙이 필요해진다.
Jira 단일 출처 + 편집 없음으로 두면 그 문제군이 통째로 사라진다:

- 이슈가 릴리스에서 빠짐 → 다음 동기화에서 **사라짐**
- 이슈 제목이 바뀜 → 다음 동기화에서 **갱신됨**
- 이슈가 릴리스에 추가됨 → 다음 동기화에서 **추가됨**

"자동 추가/수정/제거"가 전체 교체 한 번으로 달성되고, **릴리스 노트는 항상 Jira와 같다**는
단순한 보장이 생긴다. 문구를 다듬고 싶으면 마크다운으로 내보내 고친다.

**아침 자동 동기화를 허용하는 근거.** 릴리스 노트는 앱 편집이 없는 순수 미러다.
동기화는 항목 전체를 교체하므로, 자동 실행이 사용자 입력을 덮어쓰지 않는다.
실패해도 §4.1 순서 때문에 직전 결과가 남는다. 그래서 사용자 확인 없이 하루 1회 돌려도 된다.
수동 동기화 버튼은 그대로 둔다. 사용자는 낮에 새 릴리스를 바로 받을 수 있다.

---

## 2. Jira 연동 리서치 결론

### 2.1 인증 — API 토큰 + Basic Auth

`Authorization: Basic base64(email:api_token)`, 호스트는 `https://<site>.atlassian.net`.

**가장 중요한 제약: API 토큰은 최대 1년 만료다.**
2024년 12월부터 모든 신규 Atlassian Cloud API 토큰은 1일~1년 사이의 만료일을 갖는다.
무기한 토큰은 발급할 수 없고, 그 이전에 만들어진 무기한 토큰은 2025년 3월에 소급 만료됐다.

→ **"등록하고 잊는" 연동은 불가능하다.** 만료 관리가 설계에 포함돼야 한다 (§6.2).
   Notion internal integration 토큰(만료 없음)과 결정적으로 다른 점이다.

OAuth 2.0 (3LO)은 refresh token 자동 갱신이 되지만, 사용자가 Atlassian 개발자 콘솔에서
OAuth 앱을 직접 등록해야 하고 콜백 처리가 필요하다. 개인 사용자 1명이 쓰는 앱에서는
설정 부담이 만료 갱신 부담보다 크다고 판단해 API 토큰을 택했다.

### 2.2 레이트 리밋 — 사실상 제약 없음

Atlassian 공식 문서: *"API token-based traffic is not affected by this change, and will
continue to be governed by existing burst rate limits."*

API 토큰 트래픽은 포인트 기반 시간당 쿼터(기본 65,000 points/hour)의 적용을 받지 않고
**버스트 제한만** 걸린다 — GET/POST 기본 100 req/sec. 수동 동기화와 하루 1회 아침 자동 동기화의 호출량은 문제가 되지 않는다.

429 응답 시 헤더: `Retry-After`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`,
`X-RateLimit-Reset`, `RateLimit-Reason`.
권장 재시도: 지수 백오프 + 지터 (2초 시작, 최대 30초, 랜덤 계수 0.7~1.3, 최대 4회).

ETag / If-None-Match 조건부 요청은 문서화되어 있지 않다 — **의존하지 않는다**.

### 2.3 사용하는 엔드포인트

| 용도 | 엔드포인트 |
|------|-----------|
| 토큰 검증 | `GET /rest/api/3/myself` |
| 프로젝트 목록 | `GET /rest/api/3/project/search` |
| 릴리스(버전) 목록 | `GET /rest/api/3/project/{projectIdOrKey}/version` — `startAt`/`maxResults` 페이지네이션, `orderBy=-releaseDate`. `PageBeanVersion` 반환 |
| 릴리스에 묶인 이슈 | `GET /rest/api/3/search/jql` — `jql=fixVersion = <versionId>` |

`/project/{key}/versions`(복수형, 비페이지네이션)도 있지만 버전이 많은 프로젝트에서 응답이
무한정 커지므로 **페이지네이션 버전(`/version`)을 쓴다.**

### 2.4 반드시 피해야 할 것 — 구 검색 엔드포인트

**`GET|POST /rest/api/3/search`는 제거됐다.** 2024-10-31 deprecation 공지 → 2025년 중
단계적 차단 → 2025년 10월 말 전면 차단. 현재 호출하면 `410 Gone`이 반환된다.

반드시 `/rest/api/3/search/jql`을 쓴다. 구 엔드포인트와 달라진 점:

- **`fields`를 명시해야 한다.** 생략하면 필드가 거의 오지 않는다
  → 이 기능에 필요한 것만: `summary,issuetype,status,resolution,parent`
- **페이지네이션이 커서 기반**이다 — `startAt`/`total`이 없고 `nextPageToken`을 돌려받아
  다음 요청에 실어 보낸다. **토큰이 없으면 마지막 페이지**
- `nextPageToken`의 유효기간은 7일 (한 번의 동기화 안에서만 쓰므로 무관)

> 커뮤니티에 "`/search/jql`이 deprecated"라는 제목의 글이 있으나 이는 구 `/search`와의 혼동이다.
> `/search/jql`이 현재 권장 엔드포인트다.

### 2.5 매칭 키 — 버전 ID로 고정한다

Jira 버전 **이름은 언제든 바뀔 수 있다**(`v1.2.0` → `1.2.0 (hotfix)`).
이름으로 연결하면 이름이 바뀌는 순간 동기화가 조용히 끊긴다.

→ 연결은 **`jira_version_id`(불변 숫자 ID)**로 저장하고, 이름은 표시용 캐시로 함께 저장해
   동기화할 때마다 갱신한다. JQL도 ID로 조립하므로 이름 이스케이프 문제가 없다:
   `fixVersion = 10042 ORDER BY issuetype, key`

릴리스 노트에 필요한 값은 전부 표준 필드이므로 **커스텀 필드(`customfield_XXXXX`)에
의존하지 않는다** — 사이트마다 ID가 달라 이름으로 유추할 수 없기 때문이다.

### 2.6 근거

- [Project versions API group](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-project-versions/)
- [Issue search API group](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/)
- [Rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/)
- [API tokens will now have a maximum one-year expiry](https://community.atlassian.com/forums/Jira-articles/API-tokens-will-now-have-a-maximum-one-year-expiry/ba-p/2880029)
- [Manage API tokens for your Atlassian account](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/)
- [Avoiding Pitfalls: Migration to Enhanced JQL APIs](https://community.atlassian.com/forums/Jira-articles/Avoiding-Pitfalls-A-Guide-to-Smooth-Migration-to-Enhanced-JQL/ba-p/2985433)

---

## 3. 데이터 모델

**릴리스 노트는 프로젝트에 속하지 않는다.** 릴리스는 Jira의 것이므로 **릴리스 하나당 한 행**이다.
프로젝트에 묶으면 대응 프로젝트가 없는 릴리스가 목록에서 빠지고, 같은 배포 버전을 쓰는
프로젝트 수만큼 같은 릴리스가 중복으로 뜬다.

```sql
CREATE TABLE IF NOT EXISTS release_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,

  -- Jira 릴리스 연결 (§2.5 — id가 매칭 키, 이름은 표시용 캐시)
  jira_project_key TEXT NOT NULL,
  jira_version_id TEXT NOT NULL,
  version_name TEXT NOT NULL,
  description TEXT,                          -- Jira 버전 설명
  released INTEGER NOT NULL DEFAULT 0,       -- Jira released 플래그
  archived INTEGER NOT NULL DEFAULT 0,
  release_date TEXT,                         -- Jira releaseDate (YYYY-MM-DD)
  start_date TEXT,                           -- Jira startDate

  last_synced_at TEXT,                       -- NULL이면 아직 한 번도 동기화 안 됨
  last_sync_error TEXT,                      -- 마지막 실패 사유 (성공 시 NULL로 초기화)

  created_at TEXT DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT DEFAULT (datetime('now', 'localtime')),
  UNIQUE (jira_project_key, jira_version_id)
);

CREATE TABLE IF NOT EXISTS release_note_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  release_note_id INTEGER NOT NULL,
  issue_key TEXT NOT NULL,                   -- PROJ-1678
  issue_type TEXT,                           -- Story / Bug / Task
  status TEXT,                               -- 닫힘 / 해결됨 / 처리중 / 할 일
  resolution TEXT,                           -- 완료 / NULL(미해결)
  summary TEXT NOT NULL,
  parent_key TEXT,                           -- 상위 이슈 키 (있으면 하위로 들여쓰기)
  sort_order INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (release_note_id) REFERENCES release_notes(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_release_note_items_note
  ON release_note_items(release_note_id);
```

`UNIQUE (jira_project_key, jira_version_id)`가 같은 릴리스를 두 번 가져오는 것을 막는다.

### 3.1 마이그레이션

옛 DB 의 `release_notes` 에 `project_id` 가 있으면 걷어내며 중복 행을 합친다. 남길 행은 **가져온 이슈가 가장 많은 것**이다 —
중복 행들은 같은 릴리스를 가리키므로 내용이 같아야 하지만, 이슈 조회 상한(§4.3)에 걸려
어떤 행은 메타만 있을 수 있다. SQLite에는 컬럼 제약만 바꾸는 ALTER가 없어 테이블을 다시
만드는데, 이때 **FK를 꺼야 한다.** 켠 채로 `DROP TABLE`하면 `release_note_items`가
CASCADE로 함께 지워진다. `migrateReleaseNotesDropProject`가 이 순서를 지킨다.

---

## 4. 동기화 동작

### 4.1 순서 — 조회를 모두 끝낸 뒤에 쓴다

```
1. Jira에서 버전 메타 조회      GET /rest/api/3/version/{id}
2. Jira에서 이슈 전체 조회      GET /rest/api/3/search/jql  (nextPageToken 루프)
   ── 여기까지 실패하면 DB를 건드리지 않고 중단 ──
3. 트랜잭션 시작
     UPDATE release_notes  (버전 메타 + last_synced_at, last_sync_error = NULL)
     DELETE FROM release_note_items WHERE release_note_id = ?
     INSERT 새 항목들
   트랜잭션 커밋
```

**조회를 전부 마친 뒤에 삭제·삽입한다.** 네트워크 오류나 401이 중간에 나도 기존 릴리스 노트가
그대로 남는다. `DELETE`를 먼저 하고 조회하다 실패하면 데이터가 사라지는데, 이 순서가 그것을 막는다.
`better-sqlite3`의 동기 트랜잭션(`db.transaction(...)`)으로 감싸 부분 반영도 없앤다.

### 4.2 결과가 0건일 때

Jira가 0건을 반환하는 것은 **정상 상태일 수 있다**(아직 이슈를 릴리스에 붙이지 않음).
따라서 0건도 그대로 반영하되, UI에 "Jira에서 가져온 이슈: 0건"으로 **명시**해서
"동기화가 실패한 것"과 구분되게 한다. 실패는 항상 `last_sync_error`와 오류 메시지로 드러난다.

### 4.3 상한

한 릴리스에 이슈가 비정상적으로 많아도 앱이 멈추지 않도록 **최대 500건**까지만 가져오고,
초과 시 UI에 "상위 500건만 표시" 안내를 띄운다 (페이지당 100건, 최대 5페이지).

### 4.4 전체 동기화 — 진입점은 Jira다

`syncAllReleases`는 기본 Jira 프로젝트의 릴리스 목록을 받아 하나씩 훑는다.
**LinkWork 프로젝트를 전혀 보지 않는다** (§3).

- Jira에서 보관(archive)한 릴리스는 새로 끌어오지 않는다. 의도적으로 치운 것이기 때문이다.
  이미 목록에 있는 것은 사용자가 보고 있을 수 있으므로 그대로 두고 갱신한다.
- 이슈까지 받는 것은 **버전이 높은 쪽 `MAX_ISSUE_FETCH_PER_SYNC`(40)건**까지다. 릴리스당 Jira
  호출이 2회(버전 메타 + 이슈 검색)라 전부 받으면 몇 분씩 걸린다(실측 216건). 나머지는 릴리스만
  저장돼 목록에 "아직 동기화하지 않았습니다"로 남고, 행의 동기화 버튼으로 개별로 받는다.
- 이미 받아 뒀는지는 상한 계산에 넣지 않는다. 넣으면 개별 동기화로 받아 둔 릴리스가 쌓일수록
  전체 동기화가 계속 느려지고, 몇 건을 받을지도 실행할 때마다 달라진다.
- 한 릴리스의 실패가 나머지를 막지 않는다. 결과는 동기화 / 이슈 보류 / 실패로 나눠 돌려주고
  화면이 세 갈래를 그대로 보여준다 — 이슈 보류를 감추면 "가져왔는데 왜 내용이 비었지"가 된다.
- `SyncAllResult.linked` 는 이번 실행에서 새로 만든 릴리스 노트 행 수다. 활동 로그의 `신규 n건` 과 같은 값이다.
  아침 자동 동기화의 '새 항목 수'와 사이드바 릴리스 배지가 이 값을 쓴다.
- **진행 중 promise 공유.** `syncAllReleases` 가 이미 돌고 있으면, 두 번째 호출은 새로 시작하지 않고 진행 중인 promise 를 돌려받는다.
  끝나면 공유를 해제한다. 이유: 아침 자동 실행과 수동 버튼이 겹치면 같은 릴리스를 두 번 쓰고 Jira 를 두 배로 부른다.

### 4.5 목록 정렬 — 릴리스일이 아니라 버전 번호

`sortReleaseNotes`가 **시맨틱 버전 내림차순**으로 세운다. 릴리스일로 세우면 두 가지가
어긋난다. 날짜가 아직 안 잡힌 버전은 비교할 값이 없어 목록 꼭대기나 끝으로 튕기고, Jira에서 릴리스일을 나중에 손보면 같은 목록이 다시 흔들린다.

정렬을 SQL이 아니라 JS에서 하는 이유는 **문자열 비교로는 버전을 잴 수 없기** 때문이다.
사전순으로는 `4.46.0`이 `4.166.0`보다 커서 낮은 버전이 맨 위에 앉는다. `compareVersionDesc`가
마디를 숫자로 갈라 앞에서부터 잰다. 화면 목록과 AI 도구(§7)가 같은 함수를 쓴다 — 같은 질문에
화면과 AI가 다른 순서로 답하면 안 된다.

### 4.6 아침 자동 전체 동기화

`src/main/services/morning-sync.ts` 의 `runMorningSyncIfDue` 가 하루 1회 `syncAllReleases` 를 부른다.
비서 스케줄러가 60초 틱과 잠자기 복귀 때 이 함수를 부른다. 실행 시점·재시도 규칙은 [ASSISTANT.md](ASSISTANT.md) §8 이다.

- 설정: `assistant_morning_sync_enabled`(기본 `1`)가 `0` 이면 실행하지 않는다. 시각은 `assistant_morning_sync_time`(기본 `08:00`)이다. 두 설정은 설정 화면의 비서 섹션(`AssistantSection`)에 있다.
- Jira 가 연결되지 않았거나 기본 프로젝트 키가 없으면, 실행기는 `syncAllReleases` 를 부르지 않고 `skipped` 로 남긴다. 이유: 기본 키가 없으면 `syncAllReleases` 가 throw 한다.
- `net.isOnline()` 이 false 면 실행하지 않고 시도로 세지 않는다. 다음 틱에서 다시 판정한다.
- 토큰 만료(401)와 네트워크 오류는 `failed` 다. 30분 간격(`MORNING_SYNC_RETRY_MIN`)으로 하루 3회(`MORNING_SYNC_MAX_ATTEMPTS`)까지 시도한다.
- 받은 릴리스가 0건이고 실패만 있으면 그 시도는 `failed` 다. 일부만 실패하면 `ok` 이고, 실패 수는 `failedCount` 로 남는다.
- 결과는 `assistant_events` 의 `morning_sync` 행 payload 에 둔다. 필드는 `assistant-types.ts` 의 `MorningSyncPart` 다. `newCount` 는 `linked`, `updatedCount` 는 `synced` 수다.
- 아침 릴리스 동기화는 비서 최신화를 일으키지 않는다. `release_note` 활동은 스케줄러가 무시한다.
- 실행기의 파트는 릴리스 하나다(`MORNING_SYNC_PARTS = ['release']`). 옛 행 payload 에 남은 `project` 파트는 무시한다.
- 아침 전체 동기화가 성공하면 변경분 동기화의 기준 시각(`release_sync_checked_at`)도 갱신된다. 변경분 동기화가 못 잡는 삭제·이동 이슈를 하루 1회 정리하는 역할이다(§4.7).

### 4.7 변경분 동기화

릴리스 탭을 열 때와 새로고침 버튼이 부른다. 마지막 확인 이후 바뀐 이슈만 받아 해당 릴리스 항목에 반영한다.
전체 동기화가 릴리스마다 Jira 를 2번씩(최대 40개 릴리스) 불러 전부 다시 받는 비용을 줄이는 것이 목적이다.
Jira 는 GET 만 쓴다.

함수는 `release-note-sync.ts` 의 `syncReleaseChanges({ force })` 다. 순수 계산은 `planReleaseChanges`(DB·네트워크 없음)로 나눴다.

**순서.**

1. **생략.** `force` 가 아니고 기준 시각이 10분(`RELEASE_CHANGES_SKIP_MS`) 안이면 Jira 를 부르지 않는다(`mode: 'skipped'`).
2. **전체로 넘어간다.** 다음이면 전체 동기화 결과를 돌려준다(`mode: 'full'`, `full` 에 그 결과).
   - 기준 시각이 없다(다른 프로젝트의 값이거나 옛 형식이면 없는 것으로 본다. 7번).
   - 기준 시각이 7일(`RELEASE_CHANGES_MAX_AGE_MS`)보다 오래됐다.
   - 기준 시각이 미래다. 시계가 뒤로 간 것이라 조회 기간을 믿을 수 없다.
   - 바뀐 이슈 조회가 상한에 걸렸다(3번).
   전체로 넘어간 실행은 수동·아침 전체 동기화와 같은 실행(`syncAllInFlight`)을 공유한다(8번).
3. **조회.** 버전 목록 1회(`listJiraVersions(<기본 프로젝트 키>)`)와 바뀐 이슈 1회(`jira.ts` 의 `listUpdatedReleaseIssues`)를 부른다.
   - JQL 은 `project = <KEY> AND updated >= "-<N>m" ORDER BY updated DESC`, fields 는 `summary,issuetype,status,resolution,parent,fixVersions` 다.
   - `N = ceil((지금 − 기준 시각) / 1분) + 10`. 1 이상 `MAX_UPDATED_MINUTES`(7일 + 10분) 이하로 자르고, `jira.ts` 가 정수·범위를 검증한 뒤 JQL 에 넣는다.
   - 바뀐 이슈 조회가 상한(`MAX_ISSUES`, 500건)에 걸리면 전체 동기화로 넘어간다.
   - 조회가 **실패**하면 전체로 넘어가지 않고 오류를 돌려준다. DB 와 기준 시각은 그대로 둔다.
4. **계획.** 대상은 이슈를 받아 둔 릴리스(`last_synced_at` 이 있는 행)뿐이다. 아직 이슈를 받지 않은 릴리스는 건드리지 않는다.
   - 바뀐 이슈의 `fixVersions` 에 대상 릴리스의 버전 ID 가 있으면 upsert 한다. 이미 있는 항목과 issue_type·status·resolution·summary·parent_key 가 모두 같으면 upsert 로 세지 않는다.
   - 바뀐 이슈가 대상 릴리스의 항목인데 지금 `fixVersions` 에 그 버전이 없으면 삭제한다(다른 버전으로 옮겨졌거나 fixVersion 이 비워진 경우).
   - 같은 키가 여러 번 오면 처음 것(가장 최근 갱신)을 쓴다.
   - 이미 있는 릴리스의 메타(이름·설명·released·archived·release_date·start_date)가 Jira 와 다르면 메타만 고친다. `metaUpdated` 에 센다. 이슈는 다시 받지 않는다.
5. **쓰기.** 조회를 모두 끝낸 뒤 한 트랜잭션으로 메타 UPDATE, 항목 UPDATE·INSERT·DELETE 를 한다(§4.1 과 같은 이유).
   새 항목의 `sort_order` 는 그 릴리스의 현재 최댓값 + 1 이다. 같은 트랜잭션에서 대상 릴리스 전체의 `last_synced_at` 을 갱신하고 `last_sync_error` 를 지운다.
   변경이 없던 릴리스도 지금 기준으로 최신이기 때문이다. 단 직전 동기화가 실패한(`last_sync_error` 가 있는) 릴리스는 오류와 `last_synced_at` 을 그대로 둔다.
   기준 시각 이전의 변경을 못 받았을 수 있어서다. 그 릴리스의 항목 변경은 반영하고, 정리는 행 동기화·전체 동기화에 맡긴다.
   트랜잭션 뒤 기준 시각을 이번 시작 시각으로 옮긴다.
6. **새 버전.** 목록에 없던 버전(보관 아님)은 버전이 높은 것부터 `linkReleaseNote` 로 행을 만들고 `linked` 에 센다.
   이슈 수신(`syncReleaseNote`)은 그중 `MAX_ISSUE_FETCH_PER_SYNC`(40)건까지만 한다. 나머지는 행만 만들어 두고 다음 동기화가 받는다.
   한 버전의 실패는 그 행의 `last_sync_error` 에 남고 나머지를 막지 않는다.
7. **기준 시각.** `app_settings` 키 `release_sync_checked_at`(`RELEASE_SYNC_CHECKED_KEY`)에 `{"projectKey": "<KEY>", "at": "<ISO>"}` 형식으로 동기화 **시작** 시각을 저장한다. 스키마는 바꾸지 않는다.
   - 읽을 때 지금 기본 프로젝트와 `projectKey` 가 다르거나 형식이 틀리면(키 없는 옛 ISO 문자열 포함) 기준 시각이 없는 것으로 보고 전체로 넘어간다.
   - 전체 동기화(`syncAllReleases`: 수동 버튼·아침 자동·변경분에서 넘어간 경우)는 끝까지 돌면 기준 시각을 **항상** 그 시작 시각으로 옮긴다.
     전체 동기화가 throw 하면(버전 목록 조회 실패 등) 옮기지 않는다.
   - 이번 실행 전에 이미 이슈까지 받아 둔 릴리스를 이번에 다시 받지 못했으면(실패, 또는 상한 밖 이슈 보류 `metaOnly`), 그 릴리스는
     건너뛴 구간(옛 기준 시각 ~ 이번 시작)의 변경을 받지 못한 것이다. `fillSkippedReleases` 가 그 구간을 메운다.
     - 그 구간의 바뀐 이슈를 변경 이슈 조회 1회(`listUpdatedReleaseIssues`)로 받아, 그 릴리스들에만 5번과 같은 upsert·삭제를 적용한다.
       오류(`last_sync_error`)가 없는 릴리스는 최신으로 표시한다(`last_synced_at` 갱신).
     - 메울 수 없으면(옛 기준 시각이 없음·7일 초과·미래, 또는 조회 실패·상한) 그 릴리스들의 `last_synced_at` 을 비운다.
       목록에는 "가져온 이슈: n건 · 최신이 아닐 수 있습니다. 동기화로 다시 받으세요"로 보이고 변경분 대상(4번)에서 빠진다. 항목과 오류 문구는 남는다. 행 동기화 버튼으로 다시 받는다.
   - **불변식.** 다시 받지 못한 릴리스가 변경을 놓친 채 최신으로 표시되지 않고, 기준 시각은 한 릴리스의 실패 때문에 멈춰 있지 않는다(고착되지 않는다).
   - 기준 시각을 지우는 때(`clearReleaseSyncCheckpoint`, `release-note.ipc.ts`): Jira 자격 증명 저장이 성공한 뒤, 연결 해제 때, 기본 프로젝트 변경이 성공한 뒤.
     다음 번은 전체 동기화로 넘어간다. 기준 시각은 계정과 프로젝트 하나에 대한 값이기 때문이다.
     지운 뒤에 끝난 옛 실행은 기준 시각을 되살리지 않는다(`checkpointGeneration` 세대 가드).
8. **진행 공유.** 변경분 동기화가 돌고 있으면 두 번째 호출은 그 실행을 같이 기다린다. 전체 동기화가 돌고 있으면 변경분 동기화는 새로 돌지 않고 그 결과를 `mode: 'full'` 로 돌려준다.
   전체 동기화 요청은 도는 중인 변경분 동기화가 끝난 뒤에 다시 판단한다. 그 변경분이 전체로 넘어가 끝났으면 그 결과를 그대로 받는다(전체를 두 번 돌리지 않는다).
   전체 동기화는 한 번에 하나만 돈다(`runFullShared`). 둘은 겹쳐 돌지 않는다.
9. **활동 로그.** 항목 변경·새 릴리스·메타 변경이 있을 때만 1건 남긴다(`Jira 변경분 동기화 (<KEY>)`, 상세는 `릴리스 n개 · 항목 갱신 n건 · 삭제 n건 · 신규 릴리스 n건 · 메타 갱신 n건`).
   그때 `notifyDataChanged()` 로 열린 화면에 알린다. 변경이 없으면 로그를 남기지 않는다. 화면을 열 때마다 로그가 쌓이지 않게 한다.

**이렇게 정한 이유.**

- **기준에 날짜 리터럴 대신 상대 시간(`-<N>m`)을 쓴다.** JQL 의 날짜 리터럴은 Jira 사용자 프로필 시간대로 해석돼 로컬 시각과 어긋난다.
- **기준은 시작 시각이고 10분 여유를 둔다.** 동기화가 도는 동안 바뀐 이슈와 시계 차이를 놓치지 않는다. 겹쳐 받은 이슈는 upsert 라 해가 없다.
- **조회 실패를 전체로 넘기지 않는다.** 네트워크·인증 문제면 전체 동기화도 실패한다. 저장된 내용을 지키고 오류만 알린다.

**한계.** Jira 에서 삭제된 이슈와 다른 프로젝트로 옮겨진 이슈는 변경분 조회(`project = <KEY>`)에 나오지 않는다.
그 항목은 변경분 동기화로는 지워지지 않는다. 하루 1회 아침 전체 동기화(§4.6)와 릴리스 행의 개별 동기화가 항목을 통째로 교체하며 정리한다.

**IPC.** 핸들러는 `src/main/ipc/release-note.ipc.ts` 다. Jira 가 얽힌 채널은 throw 하지 않고 `{ success, … }` 로 감싼다.

| 채널 | preload | 응답 |
|---|---|---|
| `releaseNote:list` | `window.api.releaseNote.list()` | 인자 없음. 모든 릴리스 노트(항목 수 `item_count` 포함)를 버전 내림차순으로(§4.5) |
| `releaseNote:get` | `window.api.releaseNote.get(id)` | 릴리스 노트와 항목(`items`). 없으면 `null` |
| `releaseNote:sync` | `window.api.releaseNote.sync(id)` | `{ success: true, itemCount, truncated }` 또는 `{ success: false, error }` |
| `releaseNote:syncAll` | `window.api.releaseNote.syncAll()` | `{ success: true, result: SyncAllResult }` 또는 `{ success: false, error }` |
| `releaseNote:syncChanges` | `window.api.releaseNote.syncChanges(force?: boolean)` | `{ success: true, result: ReleaseChangeSyncResult }` 또는 `{ success: false, error }`. `force` 는 `true` 일 때만 강제다 |

```ts
interface SyncAllResult {
  synced: Array<{ noteId: number; version: string; itemCount: number }>   // 이슈까지 받은 릴리스
  metaOnly: Array<{ noteId: number; version: string }>                    // 상한 밖이라 이슈를 미룬 릴리스
  failed: Array<{ version: string; error: string }>
  linked: number                                                          // 새로 만든 릴리스 노트 행 수
}
```

```ts
interface ReleaseChangeSyncResult {
  mode: 'incremental' | 'full' | 'skipped'   // skipped = 10분 이내라 Jira 를 부르지 않음
  changed: Array<{ noteId: number; version: string; upserted: number; removed: number }>
  linked: number          // 새로 목록에 들어온 릴리스 수
  metaUpdated: number     // 메타가 바뀐 릴리스 수
  full?: SyncAllResult    // mode 가 'full' 일 때 전체 동기화 결과
}
```

---

## 5. Jira 서비스 (`src/main/services/jira.ts`)

`notion.ts` 패턴을 따른다. **Jira REST 호출은 전부 이 파일에만 둔다** — 엔드포인트가
바뀌어도 수정 지점이 하나다.

```
app_settings 키:
  jira_site_url          https://<site>.atlassian.net
  jira_email             계정 이메일
  jira_api_token         safeStorage 암호화 (notion_token과 동일 방식)
  jira_token_expires_at  만료일 YYYY-MM-DD — §6.2
```

- 저장 시 `GET /rest/api/3/myself`로 **검증에 성공해야만** 기록한다
- renderer에는 연결 상태(`jira:status`: 연결 여부·사이트 주소·계정 표시명·이메일·기본 프로젝트·만료일·만료 임박/만료 여부)만 노출하고 토큰 값은 내보내지 않는다
- 요청 타임아웃 15초
- 오류 매핑 (한국어 메시지):
  - `401` → 토큰이 만료됐거나 유효하지 않음, 재등록 안내
  - `403` → 해당 Jira 프로젝트 접근 권한 없음
  - `404` → 프로젝트/버전을 찾을 수 없음 (Jira에서 삭제됐을 수 있음)
    - 예외: AI 티켓 상세(`getJiraIssueDetail`)의 404 는 "티켓을 찾을 수 없거나 볼 권한이 없음"으로 바꾼다
  - `410` → 제거된 엔드포인트 호출 (코드 버그 — 발생 시 즉시 드러나야 함)
  - `429` → `Retry-After` 존중 백오프 후 재시도 (최대 4회)
- AI 대화의 Jira 조회 도구(`get_jira_issue`·`search_jira_issues`)도 이 파일의 GET(`getJiraIssueDetail`·`searchJiraIssuesForAi`)을 쓴다. 규칙은 [AI_GUARDRAILS.md](AI_GUARDRAILS.md) §8.2 에 있다

---

## 6. 지속성 보장 장치

### 6.1 실패가 데이터를 훼손하지 않는다

§4.1의 "조회 완료 후 쓰기" 순서 + 트랜잭션. 실패하면 직전 동기화 결과가 그대로 남고
`last_synced_at`도 갱신되지 않아, 화면에 "마지막 동기화: N일 전"이 정확히 유지된다.

### 6.2 토큰 만료 대응 (§2.1)

API 토큰이 1년 안에 반드시 만료되므로:

- 토큰 등록 시 **만료일을 함께 입력**받아 저장
- 만료 **30일 전부터**(`EXPIRING_SOON_DAYS`) 설정의 Jira 카드와 릴리스 탭(`JiraTokenWarning`)에 갱신 안내
- 만료 후 401이 오면 연결 상태를 "만료됨"으로 표시하고 재등록을 안내

조용히 실패해서 "왜 동기화가 안 되지" 상태로 방치되는 것을 막는 것이 목적이다.

---

## 7. AI 대화 — 조회 도구 2종

`ai-tools.ts`에 있고 `LINKWORK_TOOL_NAMES`(자동 허용)에 등재돼 있다.
읽기 전용 커넥션(`getAiReadOnlyDatabase`)만 쓰므로 쓰기 게이트가 필요 없다.

| 도구 | 용도 |
|------|------|
| `list_release_notes` | 릴리스 노트 목록 — 버전, 릴리스 여부, 항목 수, 마지막 동기화 시각. `version`으로 버전 이름 부분 검색 |
| `get_release_note` | 단건 상세 — 이슈 키·유형·상태·해결 여부·제목·상위 이슈 키 목록(최대 200건). `query` 에 ID 또는 버전 이름 |

- **Jira를 직접 호출하지 않는다.** 이미 동기화된 로컬 DB만 읽으므로 AI 대화가 느려지거나
  토큰 상태에 영향받지 않는다
- 릴리스는 프로젝트에 묶여 있지 않으므로(§3) 프로젝트로 거르는 인자가 없다
- 도구가 반환하는 이슈 제목은 **신뢰할 수 없는 외부 입력**이다 (가드레일 6절).
  기존 도구와 같이 결과는 표시용 데이터로만 취급되며, 조회 전용이라 인젝션이 성공해도
  피해 범위는 "잘못된 답변 표시"로 한정된다
- `ai-agent.ts` 의 `TOOL_LABELS` 에 한국어 라벨이 있다 (`릴리스 노트 조회`·`릴리스 노트 상세 조회`)

---

## 8. UI

### 8.1 화면 — 프로젝트 화면의 릴리스 탭

사이드바 **프로젝트** 화면의 **릴리스** 탭이 전체 목록이다.
탭은 선택할 때만 마운트한다. 그래서 탭에 들어올 때마다 아래 자동 갱신이 돈다.
옛 링크 `linkwork://view/releases` 와 `linkwork://release/{id}` 는 이 탭을 연다(뒤의 것은 그 릴리스로 포커스한다).

프로젝트로 묶지 않고 버전 내림차순으로 한 줄씩
늘어놓으며(§4.5), 상단에 버전 검색과 동기화 버튼을 둔다. 연결된 릴리스가 0건이어도 동기화
버튼은 보여야 한다 — 버튼이 행 안에만 있으면 막다른 상태가 된다.

**자동 갱신.** 탭에 들어오면 DB 목록을 먼저 그린 뒤 `syncChanges(false)` 를 부른다(§4.7). Jira 미연결이거나 기본 프로젝트가 없으면 부르지 않는다.
도는 동안 상태 줄에 "갱신 중…" 만 보이고 목록은 그대로 둔다. 실패해도 화면을 막지 않고, 오류 자리에 닫을 수 있는 한 줄로 알린다.

**버튼.** 주 버튼 "새로고침"은 `syncChanges(true)`, 보조 버튼 "전체 동기화"는 `syncAll()` 이다. 둘은 동시에 돌지 않게 서로 비활성화한다.

**상태 줄.** 헤더 오른쪽 한 자리에 "갱신 중…" > 방금 받은 변경분 결과 > 아침 동기화 상태 순으로 하나만 보인다.
변경분 결과는 "릴리스 n개에서 m건 갱신 · 신규 릴리스 k개 · 릴리스 정보 j개 갱신" 꼴이다(해당하는 부분만 잇는다)(`describeChangeSync`). 변경이 없거나 `skipped` 면 표시하지 않는다.
화면을 열 때마다 "변경 없음"이 아침 동기화 줄을 가리지 않게 하기 위해서다.
`full` 이면 전체 동기화 결과 표시(`SyncAllSummary`)를 쓴다. 펼쳐 둔 릴리스의 상세는 변경 뒤 다시 읽는다.

**아침 동기화 상태.** 상태 줄이 비어 있을 때는 아침 자동 동기화 결과 1줄을 둔다. 마지막 동기화 시각, 실패 표시와 오류 메시지, 새 항목 수(`linked`)를 보여 준다.
사이드바 프로젝트 메뉴와 릴리스 탭 라벨의 배지는 새 항목 수다. 릴리스 탭을 열 때 본 것으로 친다. 데이터는 `morningSync:status`(`window.api.morningSync.status()`) 다.
자동 실행이 꺼져 있거나 오늘 실행 전이면 상태 줄은 그 사실을 보여 준다.

행은 `components/release/ReleaseNoteRow` 다.

- 행 어디를 눌러도 이슈가 펼쳐진다. 화살표 버튼도 남긴다 — 키보드로 여닫는 통로이자
  펼침/접힘 상태 표시다. 동기화·내보내기 버튼은 클릭이 위로 새지 않도록 막는다
- 항목은 이슈 유형별로 묶어 표시하고, `parent_key`가 있으면 상위 아래로 들여쓴다
- 이슈 상태 뱃지는 중요도 순으로 색을 달리한다: 완료(연한 초록) < 진행(파랑) < 미착수(앰버)
  < 중단(빨강). 릴리스에 묶인 이슈는 거의 다 끝난 것이라(실측 160건 중 148건이 '닫힘')
  완료를 진하게 칠하면 정작 손봐야 할 항목이 묻힌다. 워크플로를 모르는 상태는 회색으로 둔다
- 이슈 키 칩은 `tokens.ts`의 `taskTag.issue` 스타일을 재사용한다
- 행의 동기화 상태 줄(`releaseSyncStatusText`): 마지막 동기화 시각이 있으면 "가져온 이슈: n건 · 마지막 동기화 …", 시각이 비었는데 이슈가 있으면(전체 동기화가 다시 받지 못한 릴리스, §4.7) "가져온 이슈: n건 · 최신이 아닐 수 있습니다. 동기화로 다시 받으세요", 둘 다 없으면 "아직 동기화하지 않았습니다"다. AI 도구 `get_release_note` 의 힌트도 같은 기준으로 갈린다
- 이슈 키 클릭 시 Jira 티켓 URL을 외부 브라우저로 연다
- 그 이슈가 프로젝트 보드 저장본에 있으면 항목 끝에 "보드에서 보기"가 붙는다. 누르면 티켓 탭에서 그 이슈를 선택·펼친다(`jiraBoardStore.revealIssue`, [PROJECT_BOARD.md](PROJECT_BOARD.md) §6.0.1). 저장본에 없으면 숨긴다
- 반대로 티켓 탭의 fixVersion 칩은 이 탭의 그 릴리스로 포커스한다

### 8.2 내보내기

릴리스 노트 마크다운 생성 → 기존 `export:saveMarkdown` IPC 재사용.
`utils/releaseNoteExport.ts` 가 **순수 함수 + 단위 테스트** 패턴으로 만든다.

### 8.3 Jira 연동 설정

설정 > 연동의 Jira 카드(`JiraConnectDialog`)에서 사이트 URL·이메일·토큰·만료일을 입력한다.
프로젝트 화면 릴리스 탭에서는 `JiraSettingsModal` 이 같은 팝업을 그 자리에서 띄운다([SETTINGS.md](SETTINGS.md)).
연결 상태와 만료 임박 경고를 함께 표시한다.

### 8.4 오늘 화면의 다음 배포 판정

오늘 대시보드의 "다음 배포" 카드와 배포 관련 신호는 렌더러 순수 모델 `components/today/releaseModel.ts` 가 정한다
(조립은 `todayModel.ts`, 화면 전체는 [ASSISTANT.md](ASSISTANT.md) §11). 입력은 Google 캘린더 일정(오늘 7일 전 0시 ~ 오늘 +21일, 선택한 캘린더 전부),
릴리스 목록(`releaseNote.list()`), 프로젝트 보드 스냅샷이다. 별도 설정은 없다.

**캘린더 일정 분류(`classifyReleaseEvent`).** 종일 일정만 본다. 제목은 앞뒤 공백을 지운 뒤 판정한다.

| 종류 | 제목 규칙 | 예 |
|------|-----------|-----|
| 배포 | `/^app\s*release\b/i`. 버전은 `/v?(\d+\.\d+\.\d+)/` 로 읽고 없으면 null | ` App Release(v4.177.0)`, ` App Release` |
| QA | `[QA]` 만 있거나 release·버전(x.y.z)이 함께 든 `[QA]` 제목(`/^\[qa\]\s*(?:$|.*(?:release|\d+\.\d+\.\d+))/i`), 또는 `/release\s*train/i` | `[QA] Release Train`, `[QA] 4.178.0` |

`[QA] 블프 본 이벤트` 처럼 배포와 무관한 행사 QA 는 배포 QA 가 아니다. 아래 릴리스 트레인의 행사로 보인다.

Google 종일 일정의 `end.date` 는 배타적이라 포함 종료일은 하루 뺀다(11/19~11/24 → 11/19~11/23).

**버전 정규화(`normalizeVersion`).** `v4.177.0`·`4.177.0` → `4.177.0`. 접미사가 붙은 이름(`4.177.0-alpha02`)과 그 밖의 형식은 null 이며 다음 배포 후보가 아니다.

**다음 배포 고르기(`resolveNextRelease`).**

1. 후보 (a) 오늘 이후 가장 가까운 캘린더 배포 일정, (b) 릴리스 날짜가 오늘 이후이고 보관되지 않았으며 정식 버전 이름인 가장 가까운 릴리스.
   **`released` 플래그는 보지 않는다** — 날짜가 미래인데 `released=1` 인 릴리스가 실제로 있다.
2. 캘린더 일정이 있으면 그것이 기준(날짜)이다. 릴리스는 버전 일치가 먼저, 같은 날짜가 다음으로 매칭한다(버전 없는 ` App Release` 는 날짜로 붙는다).
   둘 다 실패하면 `linked:false` — 카드는 "Jira 릴리스와 연결 안 됨"과 일정만 보이고 포함 이슈·위험을 말하지 않는다.
3. 캘린더 일정이 없으면 릴리스 단독이다(QA 정보 없음, `linked:true`). 둘 다 없으면 다음 배포 없음.
4. QA 구간(`assignQa`): QA 일정은 포함 종료일 이후(같은 날 포함) 가장 가까운 배포의 것이다. 종료일과 그 배포일 사이가 4일을 넘으면 어느 배포에도 묶지 않는다. 한 배포에 QA 가 여럿이면 처음~끝으로 합친다.
   지난 배포도 함께 보고 묶는다. 배포일에 다음 버전 QA 가 시작되는 트레인(12/3 4.179.0 배포 + QA 12/3~12/7 → 12/8 4.180.0)에서 그 QA 를 앞 버전에 붙이지 않으려는 규칙이다.
   오늘 화면은 캘린더를 오늘 7일 전부터 받아, 이미 끝난 QA 도 다음 배포에 묶는다.
5. 단계: 배포일 = 오늘 → `release_day`, QA 시작 ≤ 오늘 → `qa`, 그 밖 → `dev`. D-day 는 로컬 날짜 차이다.
6. 릴리스 트레인(`train`): 레인은 오늘 기준 이전 배포 1개(오늘 전 가장 최근 배포)와 다음 배포 1개뿐이다. 여러 버전을 한꺼번에 그리면 구분이 어려워서다. 각 레인은 버전·배포일·위 규칙의 QA 구간이다. 캘린더가 없으면 Jira 릴리스(날짜가 오늘 전·후인 가장 가까운 정식 버전)로 만든다(QA 없음).
   범위는 이전 배포일·다음 배포 QA 시작·오늘 중 가장 이른 날(최대 7일 전)부터 다음 배포 다음 날까지, 최소 7일이다. 이전 배포가 범위보다 앞이면 레인에서 뺀다.
   레인에 없는 뒤 버전의 일(배포일에 시작한 다음 버전 QA 등)은 `train.today` 에 함께 세어 '오늘' 줄 글로만 알린다.
   행사(`trainEvents`, `train.events`): 배포 일정이 온 캘린더(Tech 등)의 종일 일정 중 배포·QA 가 아닌 것이다. 개인 캘린더의 휴가·기념일이 섞이지 않게 캘린더로 거른다. 범위에 걸친 것만, 시작일 순 최대 6건(`TRAIN_EVENT_LIMIT`)이다.
   `trainToday` 는 오늘 일어나는 일(배포 → QA 시작 → QA 마지막 날 → QA 중)을 버전과 함께, 이어서 오늘 걸친 행사를 제목과 함께 돌려준다. 모델이 센 `train.today` 가 있으면 그것을 쓴다.

**포함 이슈.** 연결됐을 때만 센다. 스냅샷에서 fixVersion 의 id 가 릴리스의 `jira_version_id` 와 같거나 정규화한 이름이 버전과 같은 이슈 중
내 담당·에픽 아님. "내 작업" 집계는 완료 / 리뷰(진행 중 + 리뷰·QA 계열 상태명) / 진행 / 할 일이다. 카드 행은 완료를 빼고 위험 행 전부 + 나머지 3건, 넘치면 "외 n건".

**위험(`release_risk`).** 거짓 경보를 막는 쪽으로 좁게 잡는다.

- 연결됐고 내 계정을 알 때만, 그 배포에 포함된 내 이슈 중 (QA 시작 ≤ 오늘 ≤ 배포일 이면서 할 일 또는 리뷰가 아닌 진행 중) 또는 (D-1·D-day 인데 미완료).
- 여러 건이면 신호 1건으로 합치고 근거 이슈를 ref 로 붙인다. D-1 이하면 critical, 아니면 warn.
- 매칭 실패(`linked:false`), 내 계정 모름, fixVersion 이 없는 진행 중 이슈는 위험을 만들지 않는다.

배포 관련 신호는 그 밖에 `qa_start`(오늘 = QA 시작, info), `release_day`(오늘 = 배포일, warn)가 있다.

---

## 9. 테스트

1. **`src/main/services/jira.test.ts`** (fetch 모킹)
   - `nextPageToken` 페이지네이션 루프가 토큰이 사라지면 종료하는지
   - 500건 상한에서 멈추는지
   - `PageBeanVersion` 파싱 (`startAt`/`maxResults`/`isLast`)
   - 401/403/404/410/429 → 한국어 메시지 매핑
   - 429 백오프가 `Retry-After`를 존중하는지
2. **`src/main/services/release-note-sync.test.ts`**
   - 이슈 조회 실패 시 기존 항목이 **그대로 남는지** (§4.1의 핵심 보장)
   - 성공 시 항목이 전체 교체되는지 (이전 항목 잔존 없음)
   - 0건 결과가 정상 반영되는지
   - `syncAllReleases` 를 겹쳐 부르면 Jira 버전 목록 조회가 1번이고 두 호출이 같은 결과를 받는지 (§4.4)
   - `linked` 가 새로 만든 행 수와 같은지
   - 변경분 동기화(`syncReleaseChanges`, 순수 계획 `planReleaseChanges`): 10분 생략과 force, 기준 없음·7일 초과·상한 초과 시 전체 전환,
     조회 실패 시 DB·기준 시각 보존, upsert(값이 같으면 세지 않음)·sort_order, 다른 버전으로 옮긴 이슈와 fixVersion 이 비워진 이슈 삭제,
     이슈를 받지 않은 릴리스는 건드리지 않음, 새 버전 연결(보관 제외), 메타만 갱신, 변경 없을 때 활동 로그 없음, 전체 동기화와 겹치지 않음
3. **`src/renderer/src/utils/releaseNoteExport.test.ts`**
   - 이슈 유형별 그룹핑, 하위 이슈 들여쓰기, 빈 릴리스 처리
