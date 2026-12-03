// LinkWork DB 스키마(DDL + 마이그레이션)의 단일 출처.
//
// initDatabase(라이브 DB)와 백업 복원(풀어 놓은 백업 사본을 현재 스키마까지 올리는 일,
// services/backup-restore-db.ts)이 같은 함수를 쓴다. 그래서 여기에는 **스키마만** 둔다:
// - electron 을 import 하지 않는다(테스트·복원 경로에서 로드 가능해야 한다).
// - journal_mode/foreign_keys 같은 연결 설정과 activity_log 시드는 initDatabase 에 남긴다.
//   백업 사본에 가짜 활동 기록이 생기면 안 되기 때문이다.
// 여러 번 실행해도 결과가 같다(멱등).
import type Database from 'better-sqlite3'
import { RECOGNITION_AIDS_SCHEMA } from '../services/recognition-aids'
import { applyVoiceprintSchema } from '../services/voiceprint'
import { ASSISTANT_SCHEMA, migrateAssistantSchema } from '../services/assistant-schema'

/**
 * 프로젝트 보드 캐시(services/jira-board-store.ts). Jira에서 다시 받거나 다시 만들 수 있는 값이라 백업하지 않는다
 * (backup-groups.ts NON_GROUP_TABLES). 행은 기본 Jira 프로젝트 키로 나뉜다.
 * - jira_board_issues.data: JiraBoardIssue JSON. updated 는 Jira updated, synced_at 은 받은 시각(ISO)
 * - jira_board_sync.last_sync_at: 마지막 동기화(전체·증분) 시작 시각. 증분 조회의 기준점이다
 * - jira_epic_summaries: 에픽 AI 요약(버튼으로만 만든다). 에픽당 1행. data 는 JiraEpicAiSummary JSON,
 *   fingerprint 는 날짜 + 에픽·자손 상태 지문의 SHA-256. 지문이 같으면 저장본을 돌려준다.
 *   전체 동기화의 이슈 교체와 따로 둔다(교체 때 지워지지 않게). 프로젝트당 최대 50행, 오래된 것부터 지운다.
 */
export const JIRA_BOARD_SCHEMA = `
  CREATE TABLE IF NOT EXISTS jira_board_issues (
    project_key TEXT NOT NULL,
    issue_key   TEXT NOT NULL,
    data        TEXT NOT NULL,
    updated     TEXT NOT NULL,
    synced_at   TEXT NOT NULL,
    PRIMARY KEY (project_key, issue_key)
  );
  CREATE TABLE IF NOT EXISTS jira_board_sync (
    project_key        TEXT PRIMARY KEY,
    my_account_id      TEXT,
    last_full_sync_at  TEXT,
    last_sync_at       TEXT,
    truncated          INTEGER NOT NULL DEFAULT 0,
    recent_done_days   INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jira_epic_summaries (
    project_key   TEXT NOT NULL,
    epic_key      TEXT NOT NULL,
    fingerprint   TEXT NOT NULL,
    data          TEXT NOT NULL,
    generated_at  TEXT NOT NULL,
    PRIMARY KEY (project_key, epic_key)
  );
`

/**
 * 나에게 온 요청(services/request-inbox-store.ts, docs/ASSISTANT.md §11.6). Jira 할당·멘션 댓글과
 * Bitbucket 리뷰 요청을 한 행씩 둔다. 사용자 처리 상태(state)를 들고 있어 백업 work 그룹이다.
 * - id: 'jira:assigned:<키>' · 'jira:mention:<키>:<댓글 id>' · 'bitbucket:review:<ws>/<repo>#<PR id>'
 * - state: open(보임) | todo(할 일로 바꿈, todo_id) | dismissed(숨김). open 이 아니면 다시 보이지 않는다
 * - status: 원본의 진행 상태 todo | doing | done. 조회할 때마다 덮는다. done_at 은 done 이 된 시각(리뷰는 승인 시각)
 * - requested_at·first_seen_at·last_seen_at: UTC ISO. last_seen_at 은 원본 조회에 마지막으로 잡힌 시각
 */
export const REQUEST_INBOX_SCHEMA = `
  CREATE TABLE IF NOT EXISTS request_inbox (
    id            TEXT PRIMARY KEY,
    source        TEXT NOT NULL,
    kind          TEXT NOT NULL,
    title         TEXT NOT NULL,
    ref           TEXT NOT NULL,
    actor         TEXT,
    excerpt       TEXT,
    url           TEXT NOT NULL,
    requested_at  TEXT,
    state         TEXT NOT NULL DEFAULT 'open',
    todo_id       INTEGER,
    first_seen_at TEXT NOT NULL,
    last_seen_at  TEXT NOT NULL,
    status        TEXT,
    done_at       TEXT
  );
`

/** 원본 상태(status: todo·doing·done)와 완료 시각 컬럼이 없던 request_inbox 에 더한다 */
export function migrateRequestInboxStatus(db: Database.Database): void {
  const names = (db.prepare('PRAGMA table_info(request_inbox)').all() as { name: string }[]).map((c) => c.name)
  if (names.length === 0) return
  if (!names.includes('status')) db.exec('ALTER TABLE request_inbox ADD COLUMN status TEXT')
  if (!names.includes('done_at')) db.exec('ALTER TABLE request_inbox ADD COLUMN done_at TEXT')
}

/**
 * 릴리스 노트에서 project_id를 걷어낸다.
 *
 * 릴리스 노트는 Jira 릴리스의 미러라 LinkWork 프로젝트와 이어 둘 이유가 없었는데, 프로젝트마다
 * 한 행을 만들다 보니 **같은 배포 버전을 쓰는 프로젝트가 셋이면 같은 릴리스가 목록에 세 번** 떴다.
 * 이제 릴리스 하나당 한 행이고, 프로젝트 화면은 배포 버전으로 찾아 읽기만 한다.
 *
 * 남길 행은 **가져온 이슈가 가장 많은 행**이다. 중복 행들은 같은 Jira 릴리스를 가리키므로 내용이
 * 같아야 하지만, 이슈 조회 상한에 걸려 어떤 행은 메타만 있을 수 있다. 알맹이가 있는 쪽을 남긴다.
 *
 * initDatabase 안에 인라인으로 두지 않은 것은 테스트에서 직접 부르기 위해서다 —
 * 사용자의 릴리스 노트와 이슈를 통째로 옮기는 코드라 조용히 깨지면 데이터가 사라진다.
 */
export function migrateReleaseNotesDropProject(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(release_notes)').all() as { name: string }[]
  if (!columns.some((c) => c.name === 'project_id')) return

  // FK를 켠 채로 DROP하면 release_note_items가 CASCADE로 함께 지워진다. 반드시 꺼 두고,
  // PRAGMA는 트랜잭션 안에서 무시되므로 트랜잭션 밖에서 끄고 켠다.
  db.pragma('foreign_keys = OFF')
  try {
    db.exec(`
      BEGIN;

      -- 같은 릴리스를 가리키는 행 중 이슈가 가장 많은 것 하나만 남긴다
      CREATE TEMP TABLE release_notes_keep AS
        SELECT rn.id AS keep_id, rn.jira_project_key AS key, rn.jira_version_id AS version_id
        FROM release_notes rn
        WHERE rn.id = (
          SELECT r2.id FROM release_notes r2
          WHERE r2.jira_project_key = rn.jira_project_key
            AND r2.jira_version_id = rn.jira_version_id
          ORDER BY (SELECT COUNT(*) FROM release_note_items i WHERE i.release_note_id = r2.id) DESC,
                   r2.last_synced_at IS NULL,
                   r2.id
          LIMIT 1
        );

      -- 남기지 않는 행의 이슈부터 지운다 (FK를 꺼 뒀으므로 CASCADE에 기댈 수 없다)
      DELETE FROM release_note_items
      WHERE release_note_id NOT IN (SELECT keep_id FROM release_notes_keep);

      DELETE FROM release_notes
      WHERE id NOT IN (SELECT keep_id FROM release_notes_keep);

      DROP TABLE release_notes_keep;

      CREATE TABLE release_notes_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        jira_project_key TEXT NOT NULL,
        jira_version_id TEXT NOT NULL,
        version_name TEXT NOT NULL,
        description TEXT,
        released INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        release_date TEXT,
        start_date TEXT,
        last_synced_at TEXT,
        last_sync_error TEXT,
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime')),
        UNIQUE (jira_project_key, jira_version_id)
      );
      INSERT INTO release_notes_new
        SELECT id, jira_project_key, jira_version_id, version_name, description,
               released, archived, release_date, start_date, last_synced_at, last_sync_error,
               created_at, updated_at
        FROM release_notes;
      DROP TABLE release_notes;
      ALTER TABLE release_notes_new RENAME TO release_notes;
      DROP INDEX IF EXISTS idx_release_notes_unlinked;
      COMMIT;
    `)
  } finally {
    db.pragma('foreign_keys = ON')
  }
}

/**
 * 회의 요약 포맷 컬럼(topics, open_questions, keywords)을 붙인다. 모두 JSON 배열 TEXT이고,
 * 이 컬럼이 생기기 전에 만든 요약 행은 NULL로 남는다(읽는 쪽이 빈 배열로 본다).
 * 신규 설치와 구버전 DB 양쪽에서 같은 경로로 붙여, CREATE TABLE 본문을 건드리지 않는다. 멱등.
 */
export function migrateMeetingSummaryFormatColumns(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(meeting_summaries)').all() as { name: string }[]
  if (columns.length === 0) return
  const names = new Set(columns.map((c) => c.name))
  for (const col of ['topics', 'open_questions', 'keywords']) {
    if (!names.has(col)) db.exec(`ALTER TABLE meeting_summaries ADD COLUMN ${col} TEXT`)
  }
}

/** 모든 테이블을 만들고 기존 DB 를 현재 스키마까지 마이그레이션한다. */
export function applySchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      dev_start_date TEXT NOT NULL,
      dev_end_date TEXT NOT NULL,
      qa_start_date TEXT NOT NULL,
      qa_end_date TEXT NOT NULL,
      deploy_date TEXT NOT NULL,
      status TEXT DEFAULT 'active',
      -- 우선순위 'now' | 'next' | 'later'. NULL이면 미지정이고 상태 순으로만 정렬된다.
      priority TEXT,
      -- 같은 우선순위 레벨 안에서의 수동 순서 (renderer/src/utils/projectOrder.ts)
      sort_order INTEGER NOT NULL DEFAULT 0,
      -- 프로젝트 싱크업(services/project-sync.ts)이 만든·매칭한 Jira 이슈 키. 수동 프로젝트는 NULL.
      jira_issue_key TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      start_date TEXT,
      end_date TEXT,
      status TEXT DEFAULT 'pending',
      sort_order INTEGER DEFAULT 0,
      -- 1단계 부모-자식 계층. NULL이면 최상위 작업, 값이 있으면 해당 작업의 하위.
      -- SQLite ALTER TABLE로는 FK 제약을 못 붙이므로 tasks.id에 대한 논리 FK로만 둔다.
      parent_task_id INTEGER,
      -- 프로젝트 싱크업이 만든·매칭한 Jira 이슈 키. 수동 작업은 NULL.
      jira_issue_key TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS auth_tokens (
      id INTEGER PRIMARY KEY,
      provider TEXT NOT NULL DEFAULT 'google',
      access_token TEXT,
      refresh_token TEXT,
      expiry_date TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'link',
      description TEXT,
      project_id INTEGER,
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS variables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      description TEXT,
      view_type TEXT NOT NULL DEFAULT 'general',
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS memo_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      color TEXT NOT NULL DEFAULT '#6B7280',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS memos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      is_archived INTEGER NOT NULL DEFAULT 0,
      is_important INTEGER NOT NULL DEFAULT 0,
      color TEXT DEFAULT 'default',
      category_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (category_id) REFERENCES memo_categories(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id INTEGER,
      entity_name TEXT,
      action TEXT NOT NULL,
      details TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS todo_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      color TEXT NOT NULL DEFAULT '#6B7280',
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS todos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'medium',
      due_date TEXT,
      due_reminder INTEGER NOT NULL DEFAULT 0,
      is_completed INTEGER NOT NULL DEFAULT 0,
      completed_at TEXT,
      notes TEXT,
      -- 출처 링크: linkwork:// 앱 내 링크 또는 https:// URL(Jira 티켓). 형식 검사는 normalizeSourceLink
      source_link TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS todo_tag_map (
      todo_id INTEGER NOT NULL,
      tag_id INTEGER NOT NULL,
      PRIMARY KEY (todo_id, tag_id),
      FOREIGN KEY (todo_id) REFERENCES todos(id) ON DELETE CASCADE,
      FOREIGN KEY (tag_id) REFERENCES todo_tags(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS todo_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      todo_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (todo_id) REFERENCES todos(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ai_chats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '새 대화',
      session_id TEXT,
      write_mode TEXT NOT NULL DEFAULT 'ask',
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS ai_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      meta TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (chat_id) REFERENCES ai_chats(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ai_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER,
      event TEXT NOT NULL,
      tool_name TEXT,
      input TEXT,
      detail TEXT,
      duration_ms INTEGER,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    -- ── 회의 녹음 (docs/MEETING_RECORDING.md) ──
    CREATE TABLE IF NOT EXISTS meetings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '제목 없는 회의',
      -- 1이면 시스템이 붙인 제목(기본 제목 또는 요약 제목)이라 요약이 바꿀 수 있고, 0이면 사용자 제목이다.
      title_auto INTEGER NOT NULL DEFAULT 0,
      -- 항상 'meeting'. 옛 'interview' 행은 시작 시 'meeting'으로 바꾼다(migrateMeetingUnify).
      kind TEXT NOT NULL DEFAULT 'meeting',
      status TEXT NOT NULL DEFAULT 'recording',
      audio_path TEXT,
      audio_mime TEXT DEFAULT 'audio/webm',
      duration_ms INTEGER DEFAULT 0,
      language TEXT DEFAULT 'ko',
      source TEXT DEFAULT 'mic',
      expected_speakers INTEGER,
      -- 무음 컷편집: compact_audio=처리 시 수행 여부(녹음 시작 시 선택),
      -- audio_compacted=실제 적용됐는지(재처리 멱등 가드), original_duration_ms=컷편집 전 길이
      compact_audio INTEGER NOT NULL DEFAULT 1,
      audio_compacted INTEGER NOT NULL DEFAULT 0,
      original_duration_ms INTEGER,
      -- 처리 파이프라인 버전. 0=구 파이프라인/미처리,
      -- 2=무음 컷편집·용어집·참석자 힌트 파이프라인, 3=세그먼트 분할·환각 필터, 4=현재(창 임베딩 화자분리·목소리 매칭,
      -- 전체 처리 시 meeting-pipeline의 CURRENT_PIPELINE_VERSION을 기록).
      -- 요약 재생성 UI가 재분석 필요 여부 판단에 사용.
      pipeline_version INTEGER NOT NULL DEFAULT 0,
      -- 사용자가 고정한 요약 형식(services/meeting-templates.ts의 MeetingTemplateId).
      -- NULL=자동(제목 규칙 또는 요약 호출에서 모델이 고름).
      summary_template TEXT,
      -- 화자 수·구성을 사용자가 확인했는지(1=확인). 참석 인원을 고르면 1.
      speakers_confirmed INTEGER NOT NULL DEFAULT 0,
      project_id INTEGER,
      calendar_event_id TEXT,
      calendar_event_title TEXT,
      error TEXT,
      started_at TEXT DEFAULT (datetime('now', 'localtime')),
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS meeting_speakers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      speaker_key TEXT NOT NULL,
      label TEXT NOT NULL,
      display_name TEXT,
      color TEXT NOT NULL DEFAULT '#4F8EF7',
      sort_order INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS meeting_segments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      start_ms INTEGER NOT NULL,
      end_ms INTEGER NOT NULL,
      speaker_id INTEGER,
      text TEXT NOT NULL DEFAULT '',
      confidence REAL,
      speaker_corrected INTEGER NOT NULL DEFAULT 0,
      text_corrected INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE,
      FOREIGN KEY (speaker_id) REFERENCES meeting_speakers(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS meeting_cuts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      type TEXT NOT NULL DEFAULT 'silence',
      start_ms INTEGER NOT NULL,
      end_ms INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      auto INTEGER NOT NULL DEFAULT 1,
      note TEXT,
      FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS meeting_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL UNIQUE,
      tldr TEXT,
      key_points TEXT,
      decisions TEXT,
      action_items TEXT,
      next_steps TEXT,
      -- 옛 면접 요약 값. 백업 호환을 위해 컬럼만 남기고 코드는 읽거나 쓰지 않는다.
      qa_pairs TEXT,
      competencies TEXT,
      follow_ups TEXT,
      fact_checks TEXT,
      model TEXT,
      -- 이 요약을 만들 때 쓴 요약 형식. NULL=형식 도입 이전 요약.
      template_id TEXT,
      -- 요약 형식을 정한 경로: 'manual'|'title'|'auto'. NULL=도입 전 요약.
      template_source TEXT,
      -- 자동 선택(auto) 때 모델이 쓴 짧은 선택 이유. 그 외 NULL.
      template_reason TEXT,
      generated_at TEXT DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
    );

    -- 녹음 중·후 메모와 북마크(services/meeting-marks.ts). text=''이면 북마크.
    -- raw_ms=녹음 경과(일시정지 제외, 불변), at_ms=현재 오디오 시간축(컷편집 시 재매핑).
    CREATE TABLE IF NOT EXISTS meeting_marks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      raw_ms INTEGER NOT NULL,
      at_ms INTEGER NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      -- 'live'(녹음 중) | 'post'(재생 중 추가)
      origin TEXT NOT NULL DEFAULT 'live',
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE INDEX IF NOT EXISTS idx_meeting_marks_meeting ON meeting_marks(meeting_id, at_ms);

    -- 릴리스 노트: Jira 릴리스(Version) 미러링.
    -- 매칭 키는 이름이 아니라 불변 ID(jira_version_id)다 — Jira에서 버전 이름을 바꿔도
    -- 연결이 끊기지 않아야 하기 때문. version_name 이하는 표시용 캐시라 동기화마다 갱신된다.
    -- 릴리스 노트는 Jira 릴리스의 순수 미러다. LinkWork 프로젝트와는 어떤 연결도 갖지 않는다 —
    -- 프로젝트에 묶어 두면 같은 배포 버전을 쓰는 프로젝트가 여럿일 때 같은 릴리스가 그 수만큼
    -- 목록에 중복으로 뜬다. 프로젝트 화면이 필요할 때 배포 버전으로 찾아 읽기만 한다.
    CREATE TABLE IF NOT EXISTS release_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jira_project_key TEXT NOT NULL,
      jira_version_id TEXT NOT NULL,
      version_name TEXT NOT NULL,
      description TEXT,
      released INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      release_date TEXT,
      start_date TEXT,
      -- NULL이면 아직 한 번도 동기화하지 않은 상태. 동기화가 실패하면 갱신하지 않아
      -- 화면의 "마지막 동기화" 시각이 실제 성공 시점을 계속 가리킨다.
      last_synced_at TEXT,
      last_sync_error TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime')),
      UNIQUE (jira_project_key, jira_version_id)
    );

    CREATE TABLE IF NOT EXISTS release_note_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      release_note_id INTEGER NOT NULL,
      issue_key TEXT NOT NULL,
      issue_type TEXT,
      status TEXT,
      resolution TEXT,
      summary TEXT NOT NULL,
      parent_key TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (release_note_id) REFERENCES release_notes(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_release_note_items_note
      ON release_note_items(release_note_id);
  `)

  // 인식 보조 장치(용어집·구성원·회의 참석자). DDL은 이 테이블을 읽고 쓰는 서비스와
  // 한 곳에서 관리한다(services/recognition-aids.ts) — 테스트도 같은 정의를 본다.
  // meeting_attendees가 meetings/meeting_members를 참조하므로 위 DDL 뒤에 실행한다.
  db.exec(RECOGNITION_AIDS_SCHEMA)
  // 목소리 등록(화자 centroid·구성원 표본 + meeting_speakers 구성원 연결 컬럼). 정의는 services/voiceprint.ts.
  // meeting_speakers·meetings·meeting_members를 참조하므로 RECOGNITION_AIDS_SCHEMA 뒤에 실행한다.
  applyVoiceprintSchema(db)
  // 비서 테이블(daily_plans·plan_items·assistant_events). 정의는 services/assistant-schema.ts.
  db.exec(ASSISTANT_SCHEMA)
  migrateAssistantSchema(db)
  // 프로젝트 보드 캐시. 새 테이블만 만든다(기존 DB에도 IF NOT EXISTS 로 안전하게 붙는다)
  db.exec(JIRA_BOARD_SCHEMA)
  // 나에게 온 요청. 새 테이블만 만든다
  db.exec(REQUEST_INBOX_SCHEMA)
  migrateRequestInboxStatus(db)

  // Migrations for existing databases
  const memoColumns = db.prepare("PRAGMA table_info(memos)").all() as { name: string }[]
  const memoColumnNames = memoColumns.map((c) => c.name)
  if (memoColumns.length > 0 && !memoColumnNames.includes('is_important')) {
    db.exec("ALTER TABLE memos ADD COLUMN is_important INTEGER NOT NULL DEFAULT 0")
  }
  if (memoColumns.length > 0 && !memoColumnNames.includes('category_id')) {
    // SQLite limitation: ALTER TABLE ADD COLUMN cannot add an FK to an existing column,
    // but the column can still be used as a logical FK; new DBs get the constraint via CREATE.
    db.exec("ALTER TABLE memos ADD COLUMN category_id INTEGER")
  }

  const todoColumns = db.prepare("PRAGMA table_info(todos)").all() as { name: string }[]
  const todoColumnNames = todoColumns.map((c) => c.name)
  if (todoColumns.length > 0 && !todoColumnNames.includes('notes')) {
    db.exec("ALTER TABLE todos ADD COLUMN notes TEXT")
  }
  if (todoColumns.length > 0 && !todoColumnNames.includes('source_link')) {
    db.exec("ALTER TABLE todos ADD COLUMN source_link TEXT")
  }

  // AI 채팅별 쓰기 모드: readonly(읽기 전용) | ask(승인 후 쓰기, 기본) | auto(자동 쓰기)
  const aiChatColumns = db.prepare("PRAGMA table_info(ai_chats)").all() as { name: string }[]
  if (aiChatColumns.length > 0 && !aiChatColumns.map((c) => c.name).includes('write_mode')) {
    db.exec("ALTER TABLE ai_chats ADD COLUMN write_mode TEXT NOT NULL DEFAULT 'ask'")
  }

  const projectColumns = db.prepare("PRAGMA table_info(projects)").all() as { name: string }[]
  const projectColumnNames = projectColumns.map((c) => c.name)
  if (projectColumns.length > 0 && !projectColumnNames.includes('status_manual')) {
    db.exec("ALTER TABLE projects ADD COLUMN status_manual INTEGER NOT NULL DEFAULT 0")
  }
  if (projectColumns.length > 0 && !projectColumnNames.includes('deploy_version')) {
    db.exec("ALTER TABLE projects ADD COLUMN deploy_version TEXT")
  }
  // 우선순위(now/next/later)와 레벨 내 수동 순서. 기존 프로젝트는 전부 미지정(NULL)으로
  // 시작해 예전과 같은 상태 순 정렬을 유지한다.
  if (projectColumns.length > 0 && !projectColumnNames.includes('priority')) {
    db.exec("ALTER TABLE projects ADD COLUMN priority TEXT")
  }
  if (projectColumns.length > 0 && !projectColumnNames.includes('sort_order')) {
    db.exec("ALTER TABLE projects ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0")
  }
  // 프로젝트 싱크업의 매칭 키(docs/PROJECT_SYNC.md R5). 기존 프로젝트는 NULL로 시작하고
  // 싱크업이 문서 URL·이름으로 매칭하면 그때 채운다.
  if (projectColumns.length > 0 && !projectColumnNames.includes('jira_issue_key')) {
    db.exec("ALTER TABLE projects ADD COLUMN jira_issue_key TEXT")
  }

  // 작업 1단계 계층: 부모 작업 참조 컬럼. 기존 행은 자동으로 NULL(최상위)이라 하위 호환.
  // SQLite ALTER TABLE ADD COLUMN은 FK 제약을 붙일 수 없어 tasks.id에 대한 논리 FK로만 둔다.
  const taskColumns = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]
  if (taskColumns.length > 0 && !taskColumns.map((c) => c.name).includes('parent_task_id')) {
    db.exec("ALTER TABLE tasks ADD COLUMN parent_task_id INTEGER")
  }
  // 프로젝트 싱크업의 작업 매칭 키(docs/PROJECT_SYNC.md R6). 기존 작업은 NULL — 이름 속 (KEY)로 매칭되면 백필된다.
  if (taskColumns.length > 0 && !taskColumns.map((c) => c.name).includes('jira_issue_key')) {
    db.exec("ALTER TABLE tasks ADD COLUMN jira_issue_key TEXT")
  }

  // 회의: 참석 인원(지정 시 화자분리의 클러스터 수를 그 값으로 고정, null이면 자동 추정)
  const meetingColumns = db.prepare("PRAGMA table_info(meetings)").all() as { name: string }[]
  const meetingColumnNames = meetingColumns.map((c) => c.name)
  if (meetingColumns.length > 0 && !meetingColumnNames.includes('expected_speakers')) {
    db.exec("ALTER TABLE meetings ADD COLUMN expected_speakers INTEGER")
  }
  // 녹음 종류: 기존 녹음은 전부 회의로 간주(DEFAULT 'meeting')
  if (meetingColumns.length > 0 && !meetingColumnNames.includes('kind')) {
    db.exec("ALTER TABLE meetings ADD COLUMN kind TEXT NOT NULL DEFAULT 'meeting'")
  }
  // 무음 컷편집(compaction). 기존 녹음은 컷편집을 거치지 않았으므로 audio_compacted=0,
  // original_duration_ms=NULL로 시작한다. compact_audio는 앞으로의 처리에만 영향을 준다.
  if (meetingColumns.length > 0 && !meetingColumnNames.includes('compact_audio')) {
    db.exec('ALTER TABLE meetings ADD COLUMN compact_audio INTEGER NOT NULL DEFAULT 1')
  }
  if (meetingColumns.length > 0 && !meetingColumnNames.includes('audio_compacted')) {
    db.exec('ALTER TABLE meetings ADD COLUMN audio_compacted INTEGER NOT NULL DEFAULT 0')
  }
  if (meetingColumns.length > 0 && !meetingColumnNames.includes('original_duration_ms')) {
    db.exec('ALTER TABLE meetings ADD COLUMN original_duration_ms INTEGER')
  }
  // 처리 파이프라인 버전. 기존 행은 0(=구 파이프라인)으로 남아, 요약 재생성 시
  // "새 파이프라인으로 재분석이 필요한 녹음"으로 식별된다.
  if (meetingColumns.length > 0 && !meetingColumnNames.includes('pipeline_version')) {
    db.exec('ALTER TABLE meetings ADD COLUMN pipeline_version INTEGER NOT NULL DEFAULT 0')
  }
  // 요약 형식. 기존 회의는 NULL(=제목으로 자동 판별).
  if (meetingColumns.length > 0 && !meetingColumnNames.includes('summary_template')) {
    db.exec('ALTER TABLE meetings ADD COLUMN summary_template TEXT')
  }
  // 화자 확인 여부. 이 열이 생기기 전의 회의는 확인된 것으로 본다.
  if (meetingColumns.length > 0 && !meetingColumnNames.includes('speakers_confirmed')) {
    db.exec('ALTER TABLE meetings ADD COLUMN speakers_confirmed INTEGER NOT NULL DEFAULT 0')
    db.exec('UPDATE meetings SET speakers_confirmed = 1')
  }

  // 옛 면접 요약 4분류(읽지 않음)·요약 형식
  const summaryColumns = db.prepare("PRAGMA table_info(meeting_summaries)").all() as { name: string }[]
  const summaryColumnNames = summaryColumns.map((c) => c.name)
  if (summaryColumns.length > 0) {
    for (const col of ['qa_pairs', 'competencies', 'follow_ups', 'fact_checks', 'template_id']) {
      if (!summaryColumnNames.includes(col)) {
        db.exec(`ALTER TABLE meeting_summaries ADD COLUMN ${col} TEXT`)
      }
    }
  }

  // 회의 세그먼트: 사용자가 발언 텍스트를 수동 수정했는지 표시 (speaker_corrected와 동일한 패턴)
  const segmentColumns = db.prepare("PRAGMA table_info(meeting_segments)").all() as { name: string }[]
  if (segmentColumns.length > 0 && !segmentColumns.map((c) => c.name).includes('text_corrected')) {
    db.exec("ALTER TABLE meeting_segments ADD COLUMN text_corrected INTEGER NOT NULL DEFAULT 0")
  }

  migrateReleaseNotesDropProject(db)
  migrateMeetingSummaryFormatColumns(db)
  migrateMeetingUnify(db)
}

/**
 * 녹음 일원화(면접 제거)·자동 제목 플래그·요약 형식 선택 메타. 멱등이다.
 * 옛 백업 복원도 prepareBackupDb의 applySchema로 이 경로를 탄다.
 */
export function migrateMeetingUnify(db: Database.Database): void {
  const meetingColumns = db.prepare('PRAGMA table_info(meetings)').all() as { name: string }[]
  if (meetingColumns.length > 0) {
    const names = meetingColumns.map((c) => c.name)
    // 컬럼을 붙일 때만 기본 제목 행을 1로 둔다. 재실행 시 사용자 제목(title_auto=0)을 건드리지 않는다.
    if (!names.includes('title_auto')) {
      db.exec('ALTER TABLE meetings ADD COLUMN title_auto INTEGER NOT NULL DEFAULT 0')
      db.exec(
        "UPDATE meetings SET title_auto = 1 WHERE trim(title) = '' OR title IN ('제목 없는 회의', '제목 없는 면접')"
      )
    }
    if (names.includes('kind')) {
      db.exec("UPDATE meetings SET kind = 'meeting' WHERE kind <> 'meeting'")
    }
    // 옛 기본 제목만 바꾼다. 사용자가 붙인 같은 문자열(title_auto=0)은 덮지 않는다.
    db.exec("UPDATE meetings SET title = '제목 없는 회의' WHERE title = '제목 없는 면접' AND title_auto = 1")
  }
  const summaryColumns = db.prepare('PRAGMA table_info(meeting_summaries)').all() as { name: string }[]
  if (summaryColumns.length > 0) {
    const names = summaryColumns.map((c) => c.name)
    for (const col of ['template_source', 'template_reason']) {
      if (!names.includes(col)) db.exec(`ALTER TABLE meeting_summaries ADD COLUMN ${col} TEXT`)
    }
  }
}
