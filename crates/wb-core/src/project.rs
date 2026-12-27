//! v3.4.0 项目跟踪数据层（架构 §3.2 / §8-W2）。
//!
//! 三张表各管一件事，边界刻意分开（与 `0007_project_track` 同构）：
//! - [`Project`]：项目本体，软删（`deleted_at`）；
//! - [`ProjectNote`]：过程记录，时间线的**唯一事实源**；
//! - [`ProjectAttachment`]：附件，挂在过程记录上，`sha256` 是内容指纹。
//!
//! ## 为什么 `occurred_at` 与 `created_at` 必须分开
//!
//! 补录上周的拜访、今天录入，时间线要落在上周。若按 `created_at` 排序，
//! 补录会让历史错位——这是过程记录类产品的经典塌方点（架构 §3.2 明确）。
//! 本层所有排序键只用 `occurred_at`。
//!
//! ## 删除语义（§3.4）
//!
//! - 删项目 → 只软删 `project.deleted_at`，**不级联删过程记录**（记录是历史资产）。
//! - 删过程记录 → 软删 `project_note.deleted_at`，**附件文件不立即删**：
//!   `sha256` 可能被其他记录复用，由独立的回收任务按「无引用」回收。
//! - 附件缺失 → 由界面层显示占位图 + 「文件已移动」，本层只如实报告文件是否存在。
//!
//! ## 附件存储（本地优先）
//!
//! `storage_path` 是**相对数据目录**的路径（架构 §3.2）。写入按内容寻址：
//! `attachments/<sha256 前 8 位>/<sha256>.<ext>`，同一份内容跨记录只落一次盘。
//! 这样「跨记录去重」在写入时就成立，回收任务只需按引用计数判断是否可删。

use std::fs;
use std::io::Write;

use rusqlite::params;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::lead_todo::CardSnapshot;
use crate::store::{now_iso_pub, Store, StoreError};

// ───────────────────────── 项目 ─────────────────────────

/// 项目阶段短码（中文标签由界面映射，架构 §3.2）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Stage {
    Planned,
    Active,
    Closing,
    Closed,
    Archived,
}

impl Stage {
    pub fn code(&self) -> &'static str {
        match self {
            Stage::Planned => "planned",
            Stage::Active => "active",
            Stage::Closing => "closing",
            Stage::Closed => "closed",
            Stage::Archived => "archived",
        }
    }

    pub fn zh(&self) -> &'static str {
        match self {
            Stage::Planned => "筹备中",
            Stage::Active => "推进中",
            Stage::Closing => "收尾中",
            Stage::Closed => "已结项",
            Stage::Archived => "已归档",
        }
    }

    pub fn parse(s: &str) -> Option<Stage> {
        match s {
            "planned" => Some(Stage::Planned),
            "active" => Some(Stage::Active),
            "closing" => Some(Stage::Closing),
            "closed" => Some(Stage::Closed),
            "archived" => Some(Stage::Archived),
            _ => None,
        }
    }

    /// 全部阶段（界面下拉用，顺序即推进顺序）。
    pub fn all() -> [Stage; 5] {
        [Stage::Planned, Stage::Active, Stage::Closing, Stage::Closed, Stage::Archived]
    }
}

/// 建档 / 改档的草稿。只有 `name` 必填（§3.5-2 建档最小集）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ProjectDraft {
    pub name: String,
    pub client: Option<String>,
    pub area: Option<String>,
    pub stage: Option<Stage>,
    pub owner: Option<String>,
    pub summary: Option<String>,
    pub start_date: Option<String>,
    pub expect_end_date: Option<String>,
}

/// 必填项缺失的拒绝原因（界面据此高亮字段）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectReject {
    MissingName,
    /// 项目名与已有项目重复（§5.1 弹层规则「新建项目时项目名不可与已有重复」）
    DuplicateName(String),
    /// 阶段码非法
    BadStage(String),
    /// 日期不是 ISO 日期
    BadDate(String, String),
    /// 其它必填字段缺失（手动转跟踪路径：档案标识 / 采购人）
    MissingField(&'static str),
}

impl ProjectReject {
    pub fn reason(&self) -> String {
        match self {
            ProjectReject::MissingName => "项目名必填".into(),
            ProjectReject::DuplicateName(n) => format!("已有同名项目：{n}"),
            ProjectReject::BadStage(s) => format!("阶段码非法：{s}"),
            ProjectReject::BadDate(f, v) => format!("{f} 不是合法 ISO 日期：{v}"),
            ProjectReject::MissingField(f) => format!("{f}必填"),
        }
    }
}

/// 一条项目（落库形态）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub client: Option<String>,
    pub area: Option<String>,
    pub stage: String,
    pub owner: Option<String>,
    pub summary: Option<String>,
    pub start_date: Option<String>,
    pub expect_end_date: Option<String>,
    pub fiscal_year: i32,
    /// 来源关联等扩展字段（v7 建表即有该列，默认 `{}`）。
    /// A9 定案：走「`ext_json` 显式暴露」，不新增 v8 列——迁移面越小越稳。
    pub ext_json: String,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub deleted_at: Option<String>,
}

impl Project {
    pub fn stage_enum(&self) -> Stage {
        Stage::parse(&self.stage).unwrap_or(Stage::Planned)
    }
}

/// 项目 + 它的记录数 / 最近动作时间（列表页与穿透用）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectDigest {
    pub project: Project,
    pub note_count: i64,
    /// 最近一条记录的 `occurred_at`（无记录为 None）
    pub last_occurred_at: Option<String>,
}

/// 新建项目的结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatedProject {
    pub project: Project,
}

fn uuid_like() -> String {
    // 不用外部 uuid 依赖：时间戳 + 进程内纳秒计数足够本地唯一，
    // 且 id 形如 `prj:/`note:` 前缀域，与 work_item.id 同域不重名（架构 §3.2）。
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{nanos:016x}{n:04x}")
}

fn is_iso_date(s: &str) -> bool {
    // 必须是补零的 `YYYY-MM-DD`，且是日历上真存在的日期。
    //
    // 这里不能直接用 `CivilDate::parse`：它只校验 m∈1..12、d∈1..31，
    // 于是 `2026-2-30`（不补零 + 2 月 30 日）会被当成合法值。
    // 这类字符串一旦落库成 `2026-2-30T00:00:00Z`，按字符串排序会排到
    // `2026-11-24` 之后——时间线顺序当场被破坏，而且是静默的。
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    if !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) {
        return false;
    }
    let (y, m, d) = (s[0..4].parse::<i32>(), s[5..7].parse::<u32>(), s[8..10].parse::<u32>());
    let (Ok(y), Ok(m), Ok(d)) = (y, m, d) else {
        return false;
    };
    if !(1..=12).contains(&m) {
        return false;
    }
    let dim = crate::date::CivilDate::days_in_month(y, m);
    (1..=dim).contains(&d)
}

fn row_to_project(r: &rusqlite::Row<'_>) -> rusqlite::Result<Project> {
    Ok(Project {
        id: r.get("id")?,
        name: r.get("name")?,
        client: r.get("client")?,
        area: r.get("area")?,
        stage: r.get("stage")?,
        owner: r.get("owner")?,
        summary: r.get("summary")?,
        start_date: r.get("start_date")?,
        expect_end_date: r.get("expect_end_date")?,
        fiscal_year: r.get("fiscal_year")?,
        ext_json: r.get("ext_json")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        deleted_at: r.get("deleted_at")?,
    })
}

/// 建档：校验必填与唯一性，落库并返回实体。
///
/// `fiscal_year` 取 `start_date` 的年份；无 `start_date` 时取当前业务年度
/// （与 `work_item` 同口径，架构 §3.2）。
pub fn create_project(store: &Store, draft: &ProjectDraft, year: i32) -> Result<CreatedProject, ProjectReject> {
    if draft.name.trim().is_empty() {
        return Err(ProjectReject::MissingName);
    }
    let name = draft.name.trim().to_string();

    // 日期校验：非法日期当场拒绝，不静默丢弃（否则时间线会落错月）
    for (f, v) in [("start_date", &draft.start_date), ("expect_end_date", &draft.expect_end_date)] {
        if let Some(d) = v {
            if !d.trim().is_empty() && !is_iso_date(d.trim()) {
                return Err(ProjectReject::BadDate(f.to_string(), d.clone()));
            }
        }
    }

    let conn = store.conn();
    // 同名查重：只与未软删的项目比（已删项目的名字可以复用）
    let dup: Option<String> = conn
        .query_row(
            "SELECT name FROM project WHERE name=?1 AND deleted_at IS NULL",
            params![name],
            |r| r.get(0),
        )
        .ok();
    if let Some(d) = dup {
        return Err(ProjectReject::DuplicateName(d));
    }

    let stage = draft.stage.unwrap_or(Stage::Planned);
    let fy = draft
        .start_date
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| s.split('-').next())
        .and_then(|y| y.parse::<i32>().ok())
        .unwrap_or(year);

    let id = format!("prj:{}", uuid_like());
    let now = now_iso_pub();
    conn.execute(
        "INSERT INTO project (id, name, client, area, stage, owner, summary, start_date,
             expect_end_date, fiscal_year, ext_json, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'{}',?11,?11)",
        params![
            id,
            name,
            draft.client,
            draft.area,
            stage.code(),
            draft.owner,
            draft.summary,
            draft.start_date,
            draft.expect_end_date,
            fy,
            now,
        ],
    )
    .map_err(|e| ProjectReject::BadStage(e.to_string()))?;

    let project = get_project(store, &id)
        .map_err(to_reject)?
        .ok_or(ProjectReject::MissingName)?;
    Ok(CreatedProject { project })
}

/// 按 id 读项目（默认过滤软删）。
pub fn get_project(store: &Store, id: &str) -> Result<Option<Project>, StoreError> {
    let conn = store.conn();
    let mut stmt = conn.prepare("SELECT * FROM project WHERE id=?1 AND deleted_at IS NULL")?;
    let mut rows = stmt.query(params![id])?;
    if let Some(r) = rows.next()? {
        return Ok(Some(row_to_project(r)?));
    }
    Ok(None)
}

/// 项目列表：按最近动作时间倒序（无记录的项目按建档时间排后面）。
///
/// 这是任务版块首屏的读路径，`note_count` 与 `last_occurred_at` 一次带出，
/// 避免列表每行再查一次。
pub fn list_projects(store: &Store, year: i32, include_archived: bool) -> Result<Vec<ProjectDigest>, StoreError> {
    let conn = store.conn();
    let mut stmt = conn.prepare(
        "SELECT p.*,
                (SELECT COUNT(*) FROM project_note n
                  WHERE n.project_id=p.id AND n.deleted_at IS NULL) AS note_count,
                (SELECT MAX(n.occurred_at) FROM project_note n
                  WHERE n.project_id=p.id AND n.deleted_at IS NULL) AS last_occurred_at
           FROM project p
          WHERE p.fiscal_year=?1 AND p.deleted_at IS NULL
            AND (?2 OR p.archived_at IS NULL)
          ORDER BY last_occurred_at DESC, p.created_at DESC",
    )?;
    let rows = stmt.query_map(params![year, include_archived], |r| {
        Ok(ProjectDigest {
            project: row_to_project(r)?,
            note_count: r.get("note_count")?,
            last_occurred_at: r.get("last_occurred_at")?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 改档：只覆盖传入的字段（None = 不改）。`name` 改成已存在的名字同样拒绝。
pub fn update_project(store: &Store, id: &str, draft: &ProjectDraft, by: &str) -> Result<Project, ProjectReject> {
    let existing = get_project(store, id).map_err(to_reject)?;
    let Some(mut p) = existing else {
        return Err(ProjectReject::BadStage(format!("项目不存在：{id}")));
    };
    let old_stage = p.stage.clone();

    let name = draft.name.trim();
    if !name.is_empty() && name != p.name {
        // 改名要查重（同样只比未软删的项目）
        let dup: Option<String> = store
            .conn()
            .query_row(
                "SELECT name FROM project WHERE name=?1 AND deleted_at IS NULL AND id<>?2",
                params![name, id],
                |r| r.get(0),
            )
            .ok();
        if let Some(d) = dup {
            return Err(ProjectReject::DuplicateName(d));
        }
        p.name = name.to_string();
    }

    for (f, v) in [("start_date", &draft.start_date), ("expect_end_date", &draft.expect_end_date)] {
        if let Some(d) = v {
            if !d.trim().is_empty() && !is_iso_date(d.trim()) {
                return Err(ProjectReject::BadDate(f.to_string(), d.clone()));
            }
        }
    }

    if let Some(v) = &draft.client {
        p.client = Some(v.clone());
    }
    if let Some(v) = &draft.area {
        p.area = Some(v.clone());
    }
    if let Some(s) = draft.stage {
        p.stage = s.code().to_string();
    }
    if let Some(v) = &draft.owner {
        p.owner = Some(v.clone());
    }
    if let Some(v) = &draft.summary {
        p.summary = Some(v.clone());
    }
    if let Some(v) = &draft.start_date {
        p.start_date = Some(v.clone());
        // 起始日期变了，fiscal_year 跟着走（§3.4「跨年项目 fiscal_year 取 start_date 年份」）
        if let Some(y) = v.split('-').next().and_then(|y| y.parse::<i32>().ok()) {
            p.fiscal_year = y;
        }
    }
    if let Some(v) = &draft.expect_end_date {
        p.expect_end_date = Some(v.clone());
    }

    let now = now_iso_pub();
    let today_of_now: String = now.chars().take(10).collect();
    store.conn().execute(
        "UPDATE project SET name=?2, client=?3, area=?4, stage=?5, owner=?6, summary=?7,
             start_date=?8, expect_end_date=?9, fiscal_year=?10, updated_at=?11, updated_by=?12
         WHERE id=?1 AND deleted_at IS NULL",
        params![
            id, p.name, p.client, p.area, p.stage, p.owner, p.summary, p.start_date,
            p.expect_end_date, p.fiscal_year, now, by
        ],
    )
    .map_err(|e| ProjectReject::BadStage(e.to_string()))?;
    p.updated_at = Some(now);

    // 需求 3 / A7：阶段真的变了就补一条 milestone——「阶段：筹备中 → 推进中」。
    // 只在阶段发生迁移时写（同一阶段重复保存不会凭空多出一条记录）。
    if old_stage != p.stage {
        let from = Stage::parse(&old_stage).map(|s| s.zh()).unwrap_or(old_stage.as_str());
        let to = Stage::parse(&p.stage).map(|s| s.zh()).unwrap_or(p.stage.as_str());
        let _ = create_note(
            store,
            &NoteDraft {
                project_id: id.to_string(),
                work_item_id: None,
                occurred_date: today_of_now,
                occurred_time: None,
                title: Some("阶段变更".to_string()),
                body: format!("阶段：{from} → {to}"),
                place: None,
                people: None,
                kind: Some(NoteKind::Milestone),
            },
            by,
        );
    }
    Ok(p)
}

/// 软删项目：**不级联删过程记录**（§3.4，记录是历史资产）。
pub fn soft_delete_project(store: &Store, id: &str, by: &str) -> Result<bool, StoreError> {
    let now = now_iso_pub();
    let n = store.conn().execute(
        "UPDATE project SET deleted_at=?2, updated_at=?2, updated_by=?3
         WHERE id=?1 AND deleted_at IS NULL",
        params![id, now, by],
    )?;
    Ok(n > 0)
}

fn to_reject(e: StoreError) -> ProjectReject {
    ProjectReject::BadStage(e.to_string())
}

// ───────────────────────── 过程记录 ─────────────────────────

/// 记录类型（决定动作卡图标，架构 §3.2）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NoteKind {
    Note,
    Visit,
    Bid,
    Deliver,
    Milestone,
}

impl NoteKind {
    pub fn code(&self) -> &'static str {
        match self {
            NoteKind::Note => "note",
            NoteKind::Visit => "visit",
            NoteKind::Bid => "bid",
            NoteKind::Deliver => "deliver",
            NoteKind::Milestone => "milestone",
        }
    }
    pub fn zh(&self) -> &'static str {
        match self {
            NoteKind::Note => "记录",
            NoteKind::Visit => "拜访",
            NoteKind::Bid => "投标",
            NoteKind::Deliver => "交付",
            NoteKind::Milestone => "里程碑",
        }
    }
    pub fn parse(s: &str) -> Option<NoteKind> {
        match s {
            "note" => Some(NoteKind::Note),
            "visit" => Some(NoteKind::Visit),
            "bid" => Some(NoteKind::Bid),
            "deliver" => Some(NoteKind::Deliver),
            "milestone" => Some(NoteKind::Milestone),
            _ => None,
        }
    }
}

/// 录入一条过程记录的草稿（对应 §5.1 弹层字段）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NoteDraft {
    /// 归属项目（必填）
    pub project_id: String,
    /// 可选：挂在哪个具体任务上
    pub work_item_id: Option<String>,
    /// 发生日期 `YYYY-MM-DD`（必填，缺省由界面填今天）
    pub occurred_date: String,
    /// 发生时刻 `HH:MM`（可选，空则按日归月）
    pub occurred_time: Option<String>,
    /// 一行摘要（动作卡标题）
    pub title: Option<String>,
    /// 文字内容（**必填**，§5.1「实测唯一必填项」）
    pub body: String,
    pub place: Option<String>,
    /// 对接人 / 参与人（选填，自由文本）
    #[serde(default)]
    pub people: Option<String>,
    pub kind: Option<NoteKind>,
}

/// 记录字段校验失败的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoteReject {
    MissingProject,
    MissingBody,
    MissingDate,
    BadDate(String),
    ProjectNotFound(String),
    /// 要改的记录不存在或已被软删（v3.5.8「改记录」）。
    NoteNotFound(String),
    /// 落库失败（数据库层错误）。**必须与日期校验错误分开**：v3.5.4 曾把
    /// INSERT 失败的 SQLite 原文裹成「发生日期不是合法 ISO 日期：…」，界面
    /// 上看起来像用户填错日期，实际是写库失败——诊断时被这句话带偏。
    Db(String),
}

impl NoteReject {
    pub fn reason(&self) -> String {
        match self {
            NoteReject::MissingProject => "归属项目必填".into(),
            NoteReject::MissingBody => "内容必填".into(),
            NoteReject::MissingDate => "发生日期必填".into(),
            NoteReject::BadDate(d) => format!("发生日期不是合法 ISO 日期：{d}"),
            NoteReject::ProjectNotFound(id) => format!("归属项目不存在：{id}"),
            NoteReject::NoteNotFound(id) => format!("这条记录不存在或已删除：{id}"),
            NoteReject::Db(m) => format!("写入过程记录失败：{m}"),
        }
    }
}

/// 一条过程记录（落库形态）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ProjectNote {
    pub id: String,
    pub project_id: String,
    pub work_item_id: Option<String>,
    /// 发生时间（ISO datetime）。时间线与全年总览的**唯一排序键**。
    pub occurred_at: String,
    pub title: Option<String>,
    pub body: Option<String>,
    pub place: Option<String>,
    /// 对接人 / 参与人（自由文本，如「张局长、李科长」）
    #[serde(default)]
    pub people: Option<String>,
    pub kind: String,
    pub attachment_count: i64,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub deleted_at: Option<String>,
}

impl ProjectNote {
    /// 归月键 `YYYY-MM`（全年总览按它聚合，§3.3）。
    pub fn month_key(&self) -> String {
        self.occurred_at.chars().take(7).collect()
    }
}

fn row_to_note(r: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectNote> {
    Ok(ProjectNote {
        id: r.get("id")?,
        project_id: r.get("project_id")?,
        work_item_id: r.get("work_item_id")?,
        occurred_at: r.get("occurred_at")?,
        title: r.get("title")?,
        body: r.get("body")?,
        place: r.get("place")?,
        people: r.get("people")?,
        kind: r.get("kind")?,
        attachment_count: r.get("attachment_count")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        deleted_at: r.get("deleted_at")?,
    })
}

/// 把 `YYYY-MM-DD` + 可选 `HH:MM` 组成存储用 ISO datetime。
///
/// 只带日期时补 `T00:00:00Z`——**不取当前时刻**：补录历史日期若补当前时分秒，
/// 同一天内的先后顺序会变得不可解释。
fn occurred_at_from(date: &str, time: Option<&str>) -> String {
    match time.map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => format!("{date}T{t}:00Z"),
        None => format!("{date}T00:00:00Z"),
    }
}

/// 录入一条过程记录：校验 → 落库。返回实体。
pub fn create_note(store: &Store, draft: &NoteDraft, by: &str) -> Result<ProjectNote, NoteReject> {
    if draft.project_id.trim().is_empty() {
        return Err(NoteReject::MissingProject);
    }
    if draft.body.trim().is_empty() {
        return Err(NoteReject::MissingBody);
    }
    let date = draft.occurred_date.trim();
    if date.is_empty() {
        return Err(NoteReject::MissingDate);
    }
    if !is_iso_date(date) {
        return Err(NoteReject::BadDate(date.to_string()));
    }
    if get_project(store, &draft.project_id)
        .map_err(|e| NoteReject::Db(e.to_string()))?
        .is_none()
    {
        return Err(NoteReject::ProjectNotFound(draft.project_id.clone()));
    }

    let id = format!("note:{}", uuid_like());
    let now = now_iso_pub();
    let occurred_at = occurred_at_from(date, draft.occurred_time.as_deref());
    let kind = draft.kind.unwrap_or(NoteKind::Note);

    store.conn().execute(
        "INSERT INTO project_note (id, project_id, work_item_id, occurred_at, title, body,
             place, people, kind, attachment_count, created_at, updated_at, updated_by)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,0,?10,?10,?11)",
        params![
            id,
            draft.project_id,
            draft.work_item_id,
            occurred_at,
            draft.title,
            draft.body.trim(),
            draft.place,
            draft.people.as_ref().map(|v| v.trim()).filter(|v| !v.is_empty()),
            kind.code(),
            now,
            by
        ],
    )
    .map_err(|e| NoteReject::Db(e.to_string()))?;

    get_note(store, &id)
        .map_err(|e| NoteReject::Db(e.to_string()))?
        .ok_or(NoteReject::MissingBody)
}

pub fn get_note(store: &Store, id: &str) -> Result<Option<ProjectNote>, StoreError> {
    let conn = store.conn();
    let mut stmt = conn.prepare("SELECT * FROM project_note WHERE id=?1")?;
    let mut rows = stmt.query(params![id])?;
    if let Some(r) = rows.next()? {
        return Ok(Some(row_to_note(r)?));
    }
    Ok(None)
}

/// 改一条已存在的过程记录（v3.5.8）：日期 / 时刻 / 地点 / 对接人 / 内容可改，
/// **归属项目不变、附件不动**（附件增删另有入口）。已软删的记录拒绝修改。
pub fn update_note(store: &Store, id: &str, draft: &NoteDraft, by: &str) -> Result<ProjectNote, NoteReject> {
    let existing = get_note(store, id)
        .map_err(|e| NoteReject::Db(e.to_string()))?
        .ok_or_else(|| NoteReject::NoteNotFound(id.to_string()))?;
    if draft.body.trim().is_empty() {
        return Err(NoteReject::MissingBody);
    }
    let date = draft.occurred_date.trim();
    if date.is_empty() {
        return Err(NoteReject::MissingDate);
    }
    if !is_iso_date(date) {
        return Err(NoteReject::BadDate(date.to_string()));
    }

    let occurred_at = occurred_at_from(date, draft.occurred_time.as_deref());
    let title = draft
        .title
        .as_ref()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| draft.body.trim().chars().take(40).collect::<String>());
    // 类型没给就保留原值：改日期不该顺手把「拜访 / 投标 / 交付」降级成普通记录。
    let kind = draft.kind.map(|k| k.code().to_string()).unwrap_or_else(|| existing.kind.clone());
    let now = now_iso_pub();

    let changed = store
        .conn()
        .execute(
            "UPDATE project_note SET occurred_at=?2, title=?3, body=?4, place=?5, people=?6,
                 kind=?7, updated_at=?8, updated_by=?9
             WHERE id=?1 AND deleted_at IS NULL",
            params![
                id,
                occurred_at,
                title,
                draft.body.trim(),
                draft.place,
                draft.people.as_ref().map(|v| v.trim()).filter(|v| !v.is_empty()),
                kind,
                now,
                by
            ],
        )
        .map_err(|e| NoteReject::Db(e.to_string()))?;
    if changed == 0 {
        return Err(NoteReject::NoteNotFound(id.to_string()));
    }

    get_note(store, id)
        .map_err(|e| NoteReject::Db(e.to_string()))?
        .ok_or_else(|| NoteReject::NoteNotFound(id.to_string()))
}

/// 项目内时间线：按 `occurred_at` 倒序（§3.3 读路径）。
pub fn list_notes(store: &Store, project_id: &str) -> Result<Vec<ProjectNote>, StoreError> {
    let conn = store.conn();
    let mut stmt = conn.prepare(
        "SELECT * FROM project_note
          WHERE project_id=?1 AND deleted_at IS NULL
          ORDER BY occurred_at DESC",
    )?;
    let rows = stmt.query_map(params![project_id], row_to_note)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 软删过程记录：附件文件**不立即删**（`sha256` 可能被其他记录复用，§3.4）。
pub fn soft_delete_note(store: &Store, id: &str, by: &str) -> Result<bool, StoreError> {
    let now = now_iso_pub();
    let n = store.conn().execute(
        "UPDATE project_note SET deleted_at=?2, updated_at=?2, updated_by=?3
         WHERE id=?1 AND deleted_at IS NULL",
        params![id, now, by],
    )?;
    Ok(n > 0)
}

// ───────────────────────── 附件（内容寻址 + sha256 去重） ─────────────────────────

/// 一条附件（落库形态）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ProjectAttachment {
    pub id: String,
    pub note_id: String,
    pub file_name: String,
    pub ext: Option<String>,
    pub mime: Option<String>,
    pub sha256: String,
    pub size_bytes: i64,
    pub storage_path: String,
    pub sort_no: i64,
    pub updated_at: Option<String>,
    pub deleted_at: Option<String>,
    /// 落盘文件当前是否存在（读时探测，供界面显示占位图而不是空白）
    pub file_exists: bool,
}

fn row_to_attachment(r: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectAttachment> {
    Ok(ProjectAttachment {
        id: r.get("id")?,
        note_id: r.get("note_id")?,
        file_name: r.get("file_name")?,
        ext: r.get("ext")?,
        mime: r.get("mime")?,
        sha256: r.get("sha256")?,
        size_bytes: r.get("size_bytes")?,
        storage_path: r.get("storage_path")?,
        sort_no: r.get("sort_no")?,
        updated_at: r.get("updated_at")?,
        deleted_at: r.get("deleted_at")?,
        file_exists: true, // 由调用方回填
    })
}

/// 附件写入的结果：新增落盘 / 命中已有内容（跨记录去重复用）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum AttachWrite {
    /// 首次见到这份内容，写了一份新文件
    Stored,
    /// 同 sha256 已存在，复用了既有落盘文件（`saved_bytes` 是本该占用的空间）
    Reused { saved_bytes: u64 },
}

/// 附件写入结果（含去重判定）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttachedFile {
    pub attachment: ProjectAttachment,
    pub write: AttachWrite,
}

/// 内容寻址的相对路径：`attachments/<sha前8>/<sha>.<ext>`。
///
/// 按内容而不是按文件名寻址，同一份内容无论从哪条记录上传都落到同一路径，
/// 跨记录去重在写入时就成立，回收任务只需按引用计数判断。
fn content_path(sha: &str, ext: Option<&str>) -> String {
    let e = ext.map(|s| s.trim().trim_start_matches('.')).filter(|s| !s.is_empty());
    match e {
        Some(e) => format!("attachments/{}/{}.{}", &sha[..8.min(sha.len())], sha, e),
        None => format!("attachments/{}/{}", &sha[..8.min(sha.len())], sha),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

/// 把一个文件挂到过程记录上。
///
/// `local_source` 是用户选的源文件；内容按 sha256 寻址落到数据目录。
/// 若同一 sha256 的落盘文件已存在（无论属于哪条记录），**不重复写盘**，
/// 只新增一条 `project_attachment` 行指向同一 `storage_path`——这就是跨记录去重。
pub fn attach_file(
    store: &Store,
    note_id: &str,
    local_source: &std::path::Path,
    file_name: &str,
    mime: Option<&str>,
    sort_no: i64,
    by: &str,
) -> Result<AttachedFile, StoreError> {
    let bytes = fs::read(local_source).map_err(|e| StoreError::Io(format!("{}: {e}", local_source.display())))?;
    let sha = sha256_hex(&bytes);
    let ext = file_name.rsplit_once('.').map(|(_, e)| e.to_string());
    let rel = content_path(&sha, ext.as_deref());
    let abs = store.layout.root.join(&rel);

    let write = if abs.exists() {
        AttachWrite::Reused { saved_bytes: bytes.len() as u64 }
    } else {
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent).map_err(|e| StoreError::Io(e.to_string()))?;
        }
        // 先写临时文件再 rename，避免半截文件被当成完整内容
        let tmp = abs.with_extension("part");
        {
            let mut f = fs::File::create(&tmp).map_err(|e| StoreError::Io(e.to_string()))?;
            f.write_all(&bytes).map_err(|e| StoreError::Io(e.to_string()))?;
        }
        fs::rename(&tmp, &abs).map_err(|e| StoreError::Io(e.to_string()))?;
        AttachWrite::Stored
    };

    let now = now_iso_pub();
    let id = format!("att:{}", uuid_like());
    store.conn().execute(
        "INSERT INTO project_attachment (id, note_id, file_name, ext, mime, sha256, size_bytes,
             storage_path, sort_no, updated_at, updated_by)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
        params![
            id,
            note_id,
            file_name,
            ext.as_deref(),
            mime,
            sha,
            bytes.len() as i64,
            rel,
            sort_no,
            now,
            by
        ],
    )?;

    // 冗余计数（§3.2：避免每卡一次 count 查询）
    store.conn().execute(
        "UPDATE project_note SET attachment_count = attachment_count + 1 WHERE id=?1",
        params![note_id],
    )?;

    let mut att = get_attachment(store, &id)?.ok_or_else(|| StoreError::Io("附件写入后回读失败".into()))?;
    att.file_exists = abs.exists();
    Ok(AttachedFile { attachment: att, write })
}

pub fn get_attachment(store: &Store, id: &str) -> Result<Option<ProjectAttachment>, StoreError> {
    let conn = store.conn();
    let mut stmt = conn.prepare("SELECT * FROM project_attachment WHERE id=?1")?;
    let mut rows = stmt.query(params![id])?;
    if let Some(r) = rows.next()? {
        let mut a = row_to_attachment(r)?;
        a.file_exists = store.layout.root.join(&a.storage_path).exists();
        return Ok(Some(a));
    }
    Ok(None)
}

/// 一条记录的全部附件：按 `sort_no` 升序（卡片缩略图顺序）。
pub fn list_attachments(store: &Store, note_id: &str) -> Result<Vec<ProjectAttachment>, StoreError> {
    let conn = store.conn();
    let mut stmt = conn.prepare(
        "SELECT * FROM project_attachment
          WHERE note_id=?1 AND deleted_at IS NULL
          ORDER BY sort_no ASC, id ASC",
    )?;
    let rows = stmt.query_map(params![note_id], row_to_attachment)?;
    let mut out = Vec::new();
    for r in rows {
        let mut a = r?;
        // 「附件缺失」：卡片显示占位图 + 「文件已移动」，不得渲染为空白（§3.4）
        a.file_exists = store.layout.root.join(&a.storage_path).exists();
        out.push(a);
    }
    Ok(out)
}

// ───────────────────────── sha256 跨记录去重回收（带账本） ─────────────────────────

/// 回收账本的一行：一个 sha256 的引用与处置结论。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReclaimEntry {
    pub sha256: String,
    pub storage_path: String,
    pub size_bytes: i64,
    /// 回收前该内容被多少条未删记录引用
    pub live_refs: i64,
    /// 全部引用（含已删记录）的条数
    pub total_refs: i64,
    /// 处置：`keep`（仍有活引用）/ `reclaimed`（无活引用，文件已删）/ `missing`（文件本就不在）
    pub verdict: String,
    /// 回收动作实际释放的字节（`keep` 为 0）
    pub freed_bytes: i64,
}

/// 一次回收的账本。**禁止无账本硬删**（硬约束 2，照 `intel_clean.rs` 的留底模式）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReclaimLedger {
    pub generated_at: String,
    /// 账本落盘的绝对路径（调用方据此上云留痕）
    pub ledger_path: String,
    /// 回收前账本的路径（`dry_run` 时为 None；据此可对账「计划删的」与「实际删的」）
    pub before_ledger_path: Option<String>,
    pub scanned_sha256: usize,
    pub kept: usize,
    pub reclaimed: usize,
    pub missing: usize,
    pub freed_bytes: i64,
    pub entries: Vec<ReclaimEntry>,
}

/// 附件 sha256 跨记录去重回收：删掉「无任何未删记录引用」的落盘文件。
///
/// 三条硬规矩（照 `intel_clean.rs` 的留底模式）：
/// 1. **先记账后动手**：先把完整账本写到 `backups/clean/reclaim-<ts>.json`，
///    写盘成功才删文件；账本写失败则整轮中止，不删任何东西。
/// 2. **只删无活引用的内容**：判定依据是「未软删的 `project_attachment` 行」引用数。
///    已软删记录的附件行仍计入 `total_refs`，但不构成活引用——这正是要回收的对象。
/// 3. **幂等可重跑**：文件已不在时记 `missing` 而不是报错，重跑结论稳定。
///
/// `dry_run=true` 时只产账本、不删文件（界面预览用）。
pub fn reclaim_orphan_attachments(store: &Store, dry_run: bool) -> Result<ReclaimLedger, StoreError> {
    let conn = store.conn();
    let now = now_iso_pub();

    // 按 sha256 聚合：活引用 = 未软删的附件行数
    let mut stmt = conn.prepare(
        "SELECT a.sha256,
                a.storage_path,
                MAX(a.size_bytes) AS size_bytes,
                SUM(CASE WHEN a.deleted_at IS NULL AND n.deleted_at IS NULL THEN 1 ELSE 0 END) AS live_refs,
                COUNT(*) AS total_refs
           FROM project_attachment a
           JOIN project_note n ON n.id = a.note_id
          WHERE a.deleted_at IS NULL
          GROUP BY a.sha256
          ORDER BY a.sha256",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, i64>(3)?,
            r.get::<_, i64>(4)?,
        ))
    })?;

    // ── 判定阶段：只算结论，不动文件 ──
    // 计划回收的条目先用 `reclaim_pending` 记，执行阶段再改成 reclaimed / failed。
    let mut entries = Vec::new();
    for r in rows {
        let (sha, path, size, live, total) = r?;
        let abs = store.layout.root.join(&path);
        let exists = abs.exists();
        let verdict = if !exists {
            "missing"
        } else if live > 0 {
            "keep"
        } else if dry_run {
            "reclaim_dry"
        } else {
            "reclaim_pending"
        };
        entries.push(ReclaimEntry {
            sha256: sha,
            storage_path: path,
            size_bytes: size,
            live_refs: live,
            total_refs: total,
            verdict: verdict.to_string(),
            freed_bytes: 0,
        });
    }

    let dir = store.layout.backups_dir().join("clean");
    fs::create_dir_all(&dir).map_err(|e| StoreError::Io(e.to_string()))?;
    let stamp = crate::store::now_ms_pub();
    let tag = if dry_run { "reclaim-dry" } else { "reclaim" };

    // ── 阶段 1：回收前账本先落盘（硬约束 2：禁止无账本硬删）──
    // 这份账本列的是「即将被判重删掉的 sha256」与预计释放量；写盘失败即整轮中止，一个文件都不删。
    let before_path = dir.join(format!("{tag}-before-{stamp}.json"));
    let before = ReclaimLedger {
        generated_at: now.clone(),
        ledger_path: before_path.to_string_lossy().to_string(),
        before_ledger_path: None,
        scanned_sha256: entries.len(),
        kept: entries.iter().filter(|e| e.verdict == "keep").count(),
        reclaimed: 0,
        missing: entries.iter().filter(|e| e.verdict == "missing").count(),
        freed_bytes: 0,
        entries: entries.clone(),
    };
    fs::write(&before_path, serde_json::to_string_pretty(&before).unwrap_or_default())
        .map_err(|e| StoreError::Io(format!("回收前账本写入失败，本轮不删任何文件：{e}")))?;

    // ── 阶段 2：执行回收（dry_run 跳过）──
    if !dry_run {
        for e in entries.iter_mut() {
            if e.verdict != "reclaim_pending" {
                continue;
            }
            let abs = store.layout.root.join(&e.storage_path);
            match fs::remove_file(&abs) {
                Ok(_) => {
                    e.verdict = "reclaimed".into();
                    e.freed_bytes = e.size_bytes;
                }
                // 删不动就如实记，不让整轮崩掉（下次重跑会再试）
                Err(err) => e.verdict = format!("failed: {err}"),
            }
        }
    }

    let freed: i64 = entries.iter().map(|e| e.freed_bytes).sum();
    let after = ReclaimLedger {
        generated_at: now,
        ledger_path: dir.join(format!("{tag}-after-{stamp}.json")).to_string_lossy().to_string(),
        before_ledger_path: Some(before_path.to_string_lossy().to_string()),
        scanned_sha256: entries.len(),
        kept: entries.iter().filter(|e| e.verdict == "keep").count(),
        reclaimed: entries
            .iter()
            .filter(|e| e.verdict == "reclaimed" || e.verdict == "reclaim_dry")
            .count(),
        missing: entries.iter().filter(|e| e.verdict == "missing").count(),
        freed_bytes: freed,
        entries,
    };

    // ── 阶段 3：回收后账本落盘（结果真值）──
    let after_path = std::path::PathBuf::from(&after.ledger_path);
    fs::write(&after_path, serde_json::to_string_pretty(&after).unwrap_or_default())
        .map_err(|e| StoreError::Io(format!("回收后账本写入失败：{e}")))?;

    Ok(after)
}

// ───────────────────────── 存量 work_item 迁移向导 ─────────────────────────

/// 迁移预览的一行：一个 `board_code` 分组会生成什么项目。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationPlanRow {
    pub board_code: String,
    pub board_zh: String,
    pub item_count: i64,
    /// 将要创建的项目名（默认取板块中文名）
    pub project_name: String,
    /// 该组是否已有同名项目（有则复用而不新建）
    pub existing_project_id: Option<String>,
}

/// 迁移预览。**只读，不写库**——用户确认后才执行（§3.5 配套，2026-11-24 拍板）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationPlan {
    pub pending_items: i64,
    pub rows: Vec<MigrationPlanRow>,
}

/// 预览：把「有 work_item 但无 project_id」的存量行按 `board_code` 分组。
pub fn preview_work_item_migration(store: &Store) -> Result<MigrationPlan, StoreError> {
    let conn = store.conn();
    let mut stmt = conn.prepare(
        "SELECT w.board_code, COALESCE(b.zh_name, w.board_code) AS zh, COUNT(*) AS n
           FROM work_item w
           LEFT JOIN domain_board b ON b.code = w.board_code
          WHERE w.deleted_at IS NULL AND (w.project_id = '' OR w.project_id IS NULL)
          GROUP BY w.board_code
          ORDER BY n DESC, w.board_code",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
        ))
    })?;

    let mut out = Vec::new();
    let mut pending = 0i64;
    for r in rows {
        let (code, zh, n) = r?;
        pending += n;
        // 已存在同名项目则复用，避免重复建档
        let existing: Option<String> = conn
            .query_row(
                "SELECT id FROM project WHERE name=?1 AND deleted_at IS NULL",
                params![zh],
                |r| r.get(0),
            )
            .ok();
        out.push(MigrationPlanRow {
            board_code: code,
            board_zh: zh.clone(),
            item_count: n,
            project_name: zh,
            existing_project_id: existing,
        });
    }
    Ok(MigrationPlan { pending_items: pending, rows: out })
}

/// 一次迁移执行的结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationResult {
    pub projects_created: usize,
    pub projects_reused: usize,
    pub items_linked: usize,
}

/// 执行迁移：按预览的分组建项目并回填 `work_item.project_id`。
///
/// **只改 `project_id` 一列**，不动 `board_code` 与任何其他既有字段（§5.1-2）。
/// 同一组要么复用同名项目、要么新建；整个操作在一个事务里，失败全回滚。
pub fn run_work_item_migration(
    store: &Store,
    plan: &MigrationPlan,
    year: i32,
    by: &str,
) -> Result<MigrationResult, StoreError> {
    let conn = store.conn();
    let tx = conn.unchecked_transaction()?;
    let now = now_iso_pub();
    let mut created = 0usize;
    let mut reused = 0usize;
    let mut linked = 0usize;

    for row in &plan.rows {
        let pid = match &row.existing_project_id {
            Some(id) => {
                reused += 1;
                id.clone()
            }
            None => {
                let id = format!("prj:{}", uuid_like());
                tx.execute(
                    "INSERT INTO project (id, name, stage, fiscal_year, ext_json, created_at, updated_at)
                     VALUES (?1, ?2, 'active', ?3, '{}', ?4, ?4)",
                    params![id, row.project_name, year, now],
                )?;
                created += 1;
                id
            }
        };
        let n = tx.execute(
            "UPDATE work_item SET project_id=?2, updated_at=?3, updated_by=?4
              WHERE board_code=?1 AND deleted_at IS NULL AND (project_id='' OR project_id IS NULL)",
            params![row.board_code, pid, now, by],
        )?;
        linked += n;
    }
    tx.commit()?;
    Ok(MigrationResult {
        projects_created: created,
        projects_reused: reused,
        items_linked: linked,
    })
}


// ─────────────────── 手动项目转跟踪（v3.5.4 · 需求 1–5 / A1–A9） ───────────────────
//
// 手动档案（`manual_project`，唯一键 `agg_key = k:<buyer_norm>|<name_norm>`）此前
// **无法**转跟踪：情报页的「转跟踪」走条目级 `intel_set_verdict`，需要公告节点
// （`IP.itemKeyOf(n) = source_id + "|" + url`），而手动项目 `nodes` 恒为空，
// 前端在 `intel-projects.js:1184` 就直接早退了。
//
// 本模块把「转跟踪」在手动路径上换成正路：跳过条目级标记，直接建档 + 落一条
// 「手动建档」里程碑，幂等键取手动档案标识（`manual_id`），去重键取档案同一口径
// 的聚合键（`aggregate_key(buyer, project_name).key`）。
//
// 唯一键定义（A4，先定义再实现）：
//   · 幂等键 `idempotency_key = manual_id`（一份档案最多对应一个跟踪项目）；
//   · 去重键 `dedup_key = k:<buyer_norm>|<name_norm>`——**名字 + 采购人**两者归一后
//     都比，禁止只比名称字符串：同名同客户必拒、同名不同客户必允。

use crate::intel_key::aggregate_key;

/// 项目级排除的来源判别位（A6）：手动建档项目。
pub const SRC_MANUAL: &str = "manual";
/// 项目级排除的来源判别位（A6）：公告聚合项目。
pub const SRC_ANNOUNCEMENT: &str = "announcement";

/// 手动档案转跟踪的入参（由壳层从 `manual_project` 行整形而来）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ManualTrackInput {
    /// 手动档案标识（`mp:<sha>`），幂等键
    pub manual_id: String,
    pub project_name: String,
    pub buyer: String,
    pub area: Option<String>,
    pub budget: Option<String>,
    /// 录入备注（档案 note）
    pub note: Option<String>,
    pub lead_source: Option<String>,
    pub expect_method: Option<String>,
}

/// 转跟踪结果。`already_tracked = true` 时**不产生第二个项目**；`note` 仅在
/// 本次真的写入一条里程碑时非空（新建成功，或幂等命中时补记），`backfilled`
/// 单独标记「这次是补记」（A4）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManualTrackOutcome {
    pub project: Project,
    /// 本次写入的里程碑。`None` = 幂等命中且里程碑本来就在河流里。
    pub note: Option<ProjectNote>,
    pub already_tracked: bool,
    /// 幂等命中时补写了此前缺失的「手动建档」里程碑（v3.5.5 自愈）。
    #[serde(default)]
    pub backfilled: bool,
    pub idempotency_key: String,
    pub dedup_key: String,
}

/// 情报侧「已转跟踪」态需要的映射（A5）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TrackedLink {
    pub manual_id: String,
    pub project_id: String,
    pub project_name: String,
}

fn json_str(v: &serde_json::Value, k: &str) -> Option<String> {
    v.get(k).and_then(|x| x.as_str()).map(|s| s.to_string())
}

/// 解析项目 `ext_json`（坏值按空对象，不 panic）。
pub fn project_ext(project: &Project) -> serde_json::Value {
    serde_json::from_str::<serde_json::Value>(&project.ext_json).unwrap_or_else(|_| serde_json::json!({}))
}

/// 全部未软删项目（本项目本地库规模足够小，直接全取再按 ext_json 精确比对，
/// 不走 LIKE：`manual_id` 里带 `:` 与引号，LIKE 转义一旦写错就是静默漏配）。
fn live_projects(store: &Store) -> Result<Vec<Project>, StoreError> {
    let conn = store.conn();
    let mut stmt = conn.prepare("SELECT * FROM project WHERE deleted_at IS NULL")?;
    let rows = stmt.query_map([], |r| row_to_project(r))?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 按幂等键（manual_id）找已转跟踪的项目。
pub fn find_tracked_by_manual(store: &Store, manual_id: &str) -> Result<Option<Project>, StoreError> {
    let id = manual_id.trim();
    if id.is_empty() {
        return Ok(None);
    }
    for p in live_projects(store)? {
        let ext = project_ext(&p);
        if json_str(&ext, "manual_id").as_deref() == Some(id) {
            return Ok(Some(p));
        }
    }
    Ok(None)
}

/// 情报侧「已转跟踪」映射表（全部年度，含手动建档项目）。
pub fn list_manual_tracked(store: &Store) -> Result<Vec<TrackedLink>, StoreError> {
    let mut out = Vec::new();
    for p in live_projects(store)? {
        let ext = project_ext(&p);
        if json_str(&ext, "source_type").as_deref() != Some(SRC_MANUAL) {
            continue;
        }
        let Some(mid) = json_str(&ext, "manual_id") else { continue };
        out.push(TrackedLink { manual_id: mid, project_id: p.id, project_name: p.name });
    }
    Ok(out)
}

/// 转跟踪：建档（带来源关联 `ext_json`）+ 一条「手动建档」里程碑。
///
/// `today` 由调用方传入（`YYYY-MM-DD`），便于测试固定日期；
/// 生产路径传当天（`now_iso_pub()` 的日期段）。
pub fn track_manual_project(
    store: &Store,
    input: &ManualTrackInput,
    year: i32,
    actor: &str,
    today: &str,
) -> Result<ManualTrackOutcome, ProjectReject> {
    if input.manual_id.trim().is_empty() {
        return Err(ProjectReject::MissingField("手动档案标识"));
    }
    if input.project_name.trim().is_empty() {
        return Err(ProjectReject::MissingName);
    }
    if input.buyer.trim().is_empty() {
        return Err(ProjectReject::MissingField("采购人"));
    }
    let name = input.project_name.trim().to_string();
    let buyer = input.buyer.trim().to_string();
    let dedup_key = aggregate_key(&buyer, &name).key;
    let manual_id = input.manual_id.trim().to_string();

    // ① 幂等：同一份档案已转跟踪 → 不建第二个项目；但**必须确认河流里那条
    //    「手动建档」里程碑真的在**。v3.5.4 的「建档 + 写记录」不是原子操作：
    //    写库失败时项目已经提交、里程碑缺失，而幂等分支直接原样返回——这个半截
    //    状态永远补不回来（用户实测：点转跟踪后河流始终零记录）。这里补记一条，
    //    并把「是否补记」如实带回给界面。
    if let Some(p) = find_tracked_by_manual(store, &manual_id).map_err(to_reject)? {
        let backfill = backfill_manual_milestone(store, &p, actor, today)?;
        return Ok(ManualTrackOutcome {
            backfilled: backfill.is_some(),
            project: p,
            note: backfill,
            already_tracked: true,
            idempotency_key: manual_id,
            dedup_key,
        });
    }
    // ② 去重：同名 **且** 同采购人（归一后两者都相等）→ 拒绝（A4 反向用例一）
    //    同名不同采购人 → 落到下面的新建（A4 反向用例二）。
    for p in live_projects(store).map_err(to_reject)? {
        let other = aggregate_key(p.client.as_deref().unwrap_or(""), &p.name).key;
        if other == dedup_key {
            return Err(ProjectReject::DuplicateName(p.name));
        }
    }

    // ③ 建档：summary 含预算与录入备注；stage 默认筹备中；fiscal_year=当年
    let budget = input.budget.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let note = input.note.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let mut parts: Vec<String> = Vec::new();
    if let Some(b) = budget {
        parts.push(format!("预算 {b}"));
    }
    if let Some(n) = note {
        parts.push(format!("录入备注 {n}"));
    }
    let summary = if parts.is_empty() { "手动建档".to_string() } else { format!("手动建档 · {}", parts.join(" · ")) };

    let ext = serde_json::json!({
        "source_type": SRC_MANUAL,
        "manual_id": manual_id,
        "dedup_key": dedup_key,
        "buyer": buyer,
        "budget": budget,
        "note": note,
        "lead_source": input.lead_source.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        "expect_method": input.expect_method.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    })
    .to_string();

    let id = format!("prj:{}", uuid_like());
    let now = now_iso_pub();
    let stage = Stage::Planned; // 筹备中（需求 1）
    // ③/④ **同一事务**：建档与里程碑要么都落库、要么都不落库。
    //    v3.5.4 是两条独立语句（先 INSERT 项目自动提交，再 create_note），
    //    后者失败就留下「有项目、没记录」的半截状态，且再也补不回来。
    //    句柄用 `unchecked_transaction`：Store 只暴露 `&Connection`，这里不借
    //    `&mut`（与 intel_manual / pct 等处同一写法）；出错提前 return 时 tx
    //    随作用域 drop，SQLite 自动回滚。
    let tx = store
        .conn()
        .unchecked_transaction()
        .map_err(|e| ProjectReject::BadStage(format!("开启事务失败：{e}")))?;
    tx.execute(
        "INSERT INTO project (id, name, client, area, stage, owner, summary, start_date,
             expect_end_date, fiscal_year, ext_json, created_at, updated_at, updated_by)
         VALUES (?1,?2,?3,?4,?5,NULL,?6,NULL,NULL,?7,?8,?9,?9,?10)",
        params![
            id,
            name,
            buyer,
            input.area.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            stage.code(),
            summary,
            year,
            ext,
            now,
            actor
        ],
    )
    .map_err(|e| ProjectReject::BadStage(e.to_string()))?;

    let project = get_project(store, &id).map_err(to_reject)?.ok_or(ProjectReject::MissingName)?;

    // ④ 建档即留痕：一条 milestone（occurred_date=当天）。body 六个要素齐全（需求 2）
    let body = manual_milestone_body(
        &buyer,
        budget,
        note,
        input.lead_source.as_deref(),
        input.expect_method.as_deref(),
    );
    let note_row = manual_milestone_note(store, &id, body, actor, today)?;
    tx.commit()
        .map_err(|e| ProjectReject::BadStage(format!("提交事务失败：{e}")))?;

    Ok(ManualTrackOutcome {
        project,
        note: Some(note_row),
        already_tracked: false,
        backfilled: false,
        idempotency_key: manual_id,
        dedup_key,
    })
}

/// 手动建档里程碑的正文：六个要素各占一行（界面按行渲染）。
fn manual_milestone_body(
    buyer: &str,
    budget: Option<&str>,
    note: Option<&str>,
    lead_source: Option<&str>,
    expect_method: Option<&str>,
) -> String {
    let or_dash = |v: Option<&str>| {
        v.map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("（未填）")
            .to_string()
    };
    format!(
        "来源：手动建档\n采购人：{}\n预算：{}\n录入备注：{}\n线索来源：{}\n预计采购方式：{}",
        buyer,
        or_dash(budget),
        or_dash(note),
        or_dash(lead_source),
        or_dash(expect_method),
    )
}

/// 写一条「手动建档」里程碑（与界面录入走同一个 `create_note` 校验与落库路径）。
fn manual_milestone_note(
    store: &Store,
    project_id: &str,
    body: String,
    actor: &str,
    today: &str,
) -> Result<ProjectNote, ProjectReject> {
    create_note(
        store,
        &NoteDraft {
            project_id: project_id.to_string(),
            work_item_id: None,
            occurred_date: today.to_string(),
            occurred_time: None,
            title: Some("手动建档".to_string()),
            body,
            place: None,
            people: None,
            kind: Some(NoteKind::Milestone),
        },
        actor,
    )
    .map_err(|e| ProjectReject::BadStage(e.reason()))
}

/// 自愈：项目已转跟踪、但河流里缺「手动建档」里程碑时补写一条。
///
/// 幂等判据是「已有 kind=milestone 且标题为『手动建档』的记录」——按记录本身
/// 判断，而不是按「转过跟踪」这个标记判断；后者在 v3.5.4 里可能与事实不符。
pub fn backfill_manual_milestone(
    store: &Store,
    project: &Project,
    actor: &str,
    today: &str,
) -> Result<Option<ProjectNote>, ProjectReject> {
    if !is_iso_date(today) {
        return Err(ProjectReject::BadStage(format!(
            "发生日期不是合法 ISO 日期：{today}"
        )));
    }
    let existing = list_notes(store, &project.id).map_err(to_reject)?;
    if existing
        .iter()
        .any(|n| n.kind == NoteKind::Milestone.code() && n.title.as_deref() == Some("手动建档"))
    {
        return Ok(None);
    }
    let ext = project_ext(project);
    let body = manual_milestone_body(
        project.client.as_deref().unwrap_or("（未填）"),
        json_str(&ext, "budget").as_deref(),
        json_str(&ext, "note").as_deref(),
        json_str(&ext, "lead_source").as_deref(),
        json_str(&ext, "expect_method").as_deref(),
    );
    let note = manual_milestone_note(store, &project.id, body, actor, today)?;
    Ok(Some(note))
}

/// 招标情报卡片转跟踪写进河流的那条里程碑标题（自愈据此判断「是否已有」）。
pub const CARD_TRACK_NOTE_TITLE: &str = "立项跟踪（招标情报）";

/// 卡片转跟踪结果。`already_tracked` 时**不产生第二个项目**；`fiscal_year_realigned`
/// 标记这次顺手把旧版本按自然年建出的项目对齐到了产品财年（否则它在跟踪页永远不显示）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CardTrackOutcome {
    pub project: Project,
    pub note: Option<ProjectNote>,
    pub already_tracked: bool,
    pub backfilled: bool,
    pub fiscal_year_realigned: bool,
    pub idempotency_key: String,
    pub dedup_key: String,
    pub fiscal_year: i32,
}

/// 按卡片键找已转跟踪的项目（`ext_json.card_key`）。
fn find_tracked_by_card(store: &Store, card_key: &str) -> Result<Option<Project>, StoreError> {
    let k = card_key.trim();
    if k.is_empty() {
        return Ok(None);
    }
    for p in live_projects(store)? {
        if json_str(&project_ext(&p), "card_key").as_deref() == Some(k) {
            return Ok(Some(p));
        }
    }
    Ok(None)
}

/// 给已存在的项目补一条「立项跟踪（招标情报）」里程碑（幂等：按记录本身判断）。
pub fn backfill_card_milestone(
    store: &Store,
    project: &Project,
    card: &CardSnapshot,
    actor: &str,
    today: &str,
) -> Result<Option<ProjectNote>, ProjectReject> {
    let existing = list_notes(store, &project.id).map_err(to_reject)?;
    if existing
        .iter()
        .any(|n| n.kind == NoteKind::Milestone.code() && n.title.as_deref() == Some(CARD_TRACK_NOTE_TITLE))
    {
        return Ok(None);
    }
    let note = create_note(
        store,
        &NoteDraft {
            project_id: project.id.clone(),
            work_item_id: None,
            occurred_date: today.to_string(),
            occurred_time: None,
            title: Some(CARD_TRACK_NOTE_TITLE.to_string()),
            body: card.milestone_body(),
            place: None,
            people: None,
            kind: Some(NoteKind::Milestone),
        },
        actor,
    )
    .map_err(|e| ProjectReject::BadStage(e.reason()))?;
    Ok(Some(note))
}

/// **卡片直转跟踪**：把一张招标情报卡建成跟踪项目，并写一条带公告原文的里程碑。
///
/// 修的是两处真实故障：
/// ① 旧链路要求「条目级判定至少成功 1 条」才建档——公告一轮刷新后旧条目不在当前
///    快照里，判定全失败，于是点了转跟踪**根本不建档**，只弹一句「失败 N 条」；
/// ② 旧链路用 `new Date().getFullYear()`（自然年 2026）当财年，而跟踪页按产品财年
///    查询，**项目在库里却永远看不见**。这里财年由界面同一来源传入。
///
/// 幂等：同一张卡（`ext_json.card_key`）只建一个项目；按「同名 + 同采购人」命中的
/// 旧项目也会被认领（补写 card_key、对齐财年、补里程碑），不另建第二个。
pub fn track_card_project(
    store: &Store,
    card: &CardSnapshot,
    year: i32,
    actor: &str,
    today: &str,
) -> Result<CardTrackOutcome, ProjectReject> {
    let name = card.title.trim().to_string();
    if name.is_empty() {
        return Err(ProjectReject::MissingName);
    }
    if !is_iso_date(today) {
        return Err(ProjectReject::BadDate("today".into(), today.to_string()));
    }
    let buyer = card.org.trim().to_string();
    let key = card.dedup_key();
    let dedup_key = aggregate_key(&buyer, &name).key;

    // ① 同一张卡已转过跟踪
    if let Some(p) = find_tracked_by_card(store, &key).map_err(to_reject)? {
        let realigned = realign_fiscal_year(store, &p, year, actor).map_err(to_reject)?;
        let note = backfill_card_milestone(store, &p, card, actor, today)?;
        return Ok(CardTrackOutcome {
            backfilled: note.is_some(),
            project: p,
            note,
            already_tracked: true,
            fiscal_year_realigned: realigned,
            idempotency_key: key,
            dedup_key,
            fiscal_year: year,
        });
    }

    // ② 同名同采购人的既有项目（旧版转跟踪建出来的）：认领而不是再造一个
    for p in live_projects(store).map_err(to_reject)? {
        let other = aggregate_key(p.client.as_deref().unwrap_or(""), &p.name).key;
        if other == dedup_key {
            let mut ext = project_ext(&p);
            if let Some(obj) = ext.as_object_mut() {
                obj.insert("card_key".into(), serde_json::json!(key));
                obj.insert("source_type".into(), serde_json::json!("intel_card"));
            }
            store
                .conn()
                .execute(
                    "UPDATE project SET ext_json = ?2, updated_at = ?3, updated_by = ?4 WHERE id = ?1",
                    params![p.id, ext.to_string(), now_iso_pub(), actor],
                )
                .map_err(|e| ProjectReject::BadStage(e.to_string()))?;
            let fresh = get_project(store, &p.id).map_err(to_reject)?.unwrap_or(p);
            let realigned = realign_fiscal_year(store, &fresh, year, actor).map_err(to_reject)?;
            let note = backfill_card_milestone(store, &fresh, card, actor, today)?;
            return Ok(CardTrackOutcome {
                backfilled: note.is_some(),
                project: fresh,
                note,
                already_tracked: true,
                fiscal_year_realigned: realigned,
                idempotency_key: key,
                dedup_key,
                fiscal_year: year,
            });
        }
    }

    // ③ 新建：项目 + 里程碑同一事务（避免「有项目、没记录」的半截状态）
    let mut parts: Vec<String> = Vec::new();
    if !card.budget.trim().is_empty() {
        parts.push(format!("预算 {}", card.budget.trim()));
    }
    if !card.stage.trim().is_empty() {
        parts.push(format!("当前阶段 {}", card.stage.trim()));
    }
    if !card.latest_date.trim().is_empty() {
        parts.push(format!("最新公告 {}", card.latest_date.trim()));
    }
    let summary = if parts.is_empty() {
        "招标情报转跟踪".to_string()
    } else {
        format!("招标情报转跟踪 · {}", parts.join(" · "))
    };

    let ext = serde_json::json!({
        "source_type": "intel_card",
        "card_key": key,
        "dedup_key": dedup_key,
        "buyer": buyer,
        "budget": card.budget.trim(),
        "intel_url": card.url.trim(),
        "intel_source": card.source.trim(),
        "latest_announcement_at": card.latest_date.trim(),
        "hit_words": card.hit_words,
        "announcement_count": card.nodes.len(),
    })
    .to_string();

    let id = format!("prj:{}", uuid_like());
    let now = now_iso_pub();
    let tx = store
        .conn()
        .unchecked_transaction()
        .map_err(|e| ProjectReject::BadStage(format!("开启事务失败：{e}")))?;
    tx.execute(
        "INSERT INTO project (id, name, client, area, stage, owner, summary, start_date,
             expect_end_date, fiscal_year, ext_json, created_at, updated_at, updated_by)
         VALUES (?1,?2,?3,?4,?5,NULL,?6,NULL,NULL,?7,?8,?9,?9,?10)",
        params![
            id,
            name,
            if buyer.is_empty() { None } else { Some(buyer.as_str()) },
            if card.area.trim().is_empty() { None } else { Some(card.area.trim()) },
            Stage::Planned.code(),
            summary,
            year,
            ext,
            now,
            actor
        ],
    )
    .map_err(|e| ProjectReject::BadStage(e.to_string()))?;
    let note = create_note(
        store,
        &NoteDraft {
            project_id: id.clone(),
            work_item_id: None,
            occurred_date: today.to_string(),
            occurred_time: None,
            title: Some(CARD_TRACK_NOTE_TITLE.to_string()),
            body: card.milestone_body(),
            place: None,
            people: None,
            kind: Some(NoteKind::Milestone),
        },
        actor,
    )
    .map_err(|e| ProjectReject::BadStage(e.reason()))?;
    tx.commit()
        .map_err(|e| ProjectReject::BadStage(format!("提交事务失败：{e}")))?;
    let project = get_project(store, &id).map_err(to_reject)?.ok_or(ProjectReject::MissingName)?;

    Ok(CardTrackOutcome {
        project,
        note: Some(note),
        already_tracked: false,
        backfilled: false,
        fiscal_year_realigned: false,
        idempotency_key: key,
        dedup_key,
        fiscal_year: year,
    })
}

/// 把项目的财年对齐到给定财年（不同才写）。返回是否真的改过。
fn realign_fiscal_year(store: &Store, p: &Project, year: i32, actor: &str) -> Result<bool, StoreError> {
    if p.fiscal_year == year {
        return Ok(false);
    }
    store.conn().execute(
        "UPDATE project SET fiscal_year=?2, updated_at=?3, updated_by=?4 WHERE id=?1",
        params![p.id, year, now_iso_pub(), actor],
    )?;
    Ok(true)
}

/// 启动自愈：①把手动建档项目的财年对齐到产品财年（`FISCAL_YEAR`），
/// ②给「已转跟踪但河流缺建档里程碑」的手动项目补记。
///
/// ① 的必要性来自 v3.5.4 的真实缺陷：壳层建档时用**自然年**（`d.year`）兜底
/// 财年，而跟踪页查询用的是 `fiscal_year` 命名的产品财年常量（2027）。于是
/// 2026 年建出的手动项目 fiscal_year=2026，跟踪页按 2027 查，**项目在库里却
/// 永远不显示**——用户看到的就是「跟踪页只有一条公告聚合项目，我的手动项目
/// 根本没出现」。跟踪页只按该常量查询、没有年份切换入口，所以把没有记录的
/// 财年对齐到产品财年不会让任何可见数据消失。
///
/// 单条失败不阻断其余（返回 realigned / healed / failed，界面如实说明）。
pub fn heal_manual_milestones(
    store: &Store,
    actor: &str,
    today: &str,
) -> Result<(usize, usize, usize), StoreError> {
    let mut realigned = 0usize;
    let mut healed = 0usize;
    let mut failed = 0usize;
    let fiscal = crate::FISCAL_YEAR;
    for p in live_projects(store)? {
        let ext = project_ext(&p);
        if json_str(&ext, "source_type").as_deref() != Some(SRC_MANUAL) {
            continue;
        }
        if p.fiscal_year != fiscal {
            let now = now_iso_pub();
            match store.conn().execute(
                "UPDATE project SET fiscal_year=?2, updated_at=?3, updated_by=?4 WHERE id=?1",
                params![p.id, fiscal, now, actor],
            ) {
                Ok(_) => realigned += 1,
                Err(_) => {
                    failed += 1;
                    continue;
                }
            }
        }
        match backfill_manual_milestone(store, &p, actor, today) {
            Ok(Some(_)) => healed += 1,
            Ok(None) => {}
            Err(_) => failed += 1,
        }
    }
    Ok((realigned, healed, failed))
}

// ───────────────── 项目级排除（A6：审计 / 隐藏 / 恢复 / 可查） ─────────────────
//
// 与情报侧项目级排除名单（`intel_state.json: excluded_projects`）的关系：
// 本表是**审计与恢复的事实源**（带来源判别位、四要素、恢复记录）；
// 名单集合是运行期过滤缓存，由壳层按「本表中未恢复的行」重建。

/// 一条项目级排除登记。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ProjectExclusion {
    pub id: String,
    pub project_key: String,
    /// `manual` | `announcement`（判别位，非空；禁止用空目标键当哨兵）
    pub source_type: String,
    pub reason: String,
    pub actor: String,
    pub created_at: String,
    pub restored_at: Option<String>,
    pub restore_actor: Option<String>,
    pub restore_reason: Option<String>,
}

/// 排除登记被拒的原因（带错误码，界面/日志都能直接用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExclusionReject {
    EmptyKey,
    BadSourceType(String),
    EmptyReason,
    EmptyActor,
    Db(String),
}

impl ExclusionReject {
    pub fn code(&self) -> &'static str {
        match self {
            ExclusionReject::EmptyKey => "E_EXCL_KEY",
            ExclusionReject::BadSourceType(_) => "E_EXCL_SOURCE_TYPE",
            ExclusionReject::EmptyReason => "E_EXCL_REASON",
            ExclusionReject::EmptyActor => "E_EXCL_ACTOR",
            ExclusionReject::Db(_) => "E_EXCL_DB",
        }
    }
    pub fn reason(&self) -> String {
        match self {
            ExclusionReject::EmptyKey => "排除被拒（E_EXCL_KEY）：项目键必填——不用「空键」当哨兵值".into(),
            ExclusionReject::BadSourceType(t) => {
                format!("排除被拒（E_EXCL_SOURCE_TYPE）：来源判别位非法「{t}」，只接受 manual / announcement")
            }
            ExclusionReject::EmptyReason => "排除被拒（E_EXCL_REASON）：必须填写排除原因".into(),
            ExclusionReject::EmptyActor => "排除被拒（E_EXCL_ACTOR）：必须记录操作人".into(),
            ExclusionReject::Db(d) => format!("排除登记写库失败（E_EXCL_DB）：{d}"),
        }
    }
}

fn row_to_exclusion(r: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectExclusion> {
    Ok(ProjectExclusion {
        id: r.get("id")?,
        project_key: r.get("project_key")?,
        source_type: r.get("source_type")?,
        reason: r.get("reason")?,
        actor: r.get("actor")?,
        created_at: r.get("created_at")?,
        restored_at: r.get("restored_at")?,
        restore_actor: r.get("restore_actor")?,
        restore_reason: r.get("restore_reason")?,
    })
}

/// 登记一条项目级排除（幂等：同一项目键已有未恢复行时原样返回，不重复写审计）。
pub fn record_exclusion(
    store: &Store,
    project_key: &str,
    source_type: &str,
    reason: &str,
    actor: &str,
) -> Result<ProjectExclusion, ExclusionReject> {
    let key = project_key.trim();
    if key.is_empty() {
        return Err(ExclusionReject::EmptyKey);
    }
    let src = source_type.trim();
    if src != SRC_MANUAL && src != SRC_ANNOUNCEMENT {
        return Err(ExclusionReject::BadSourceType(source_type.to_string()));
    }
    let why = reason.trim();
    if why.is_empty() {
        return Err(ExclusionReject::EmptyReason);
    }
    let who = actor.trim();
    if who.is_empty() {
        return Err(ExclusionReject::EmptyActor);
    }
    if let Some(row) = active_exclusion_of(store, key).map_err(|e| ExclusionReject::Db(e.to_string()))? {
        return Ok(row);
    }
    let id = format!("pex:{}", uuid_like());
    let now = now_iso_pub();
    store
        .conn()
        .execute(
            "INSERT INTO project_exclusion (id, project_key, source_type, reason, actor, created_at)
             VALUES (?1,?2,?3,?4,?5,?6)",
            params![id, key, src, why, who, now],
        )
        .map_err(|e| ExclusionReject::Db(e.to_string()))?;
    Ok(ProjectExclusion {
        id,
        project_key: key.to_string(),
        source_type: src.to_string(),
        reason: why.to_string(),
        actor: who.to_string(),
        created_at: now,
        restored_at: None,
        restore_actor: None,
        restore_reason: None,
    })
}

/// 恢复：把该项目键的未恢复行置为已恢复（不删行，历史仍可查）。
pub fn restore_exclusion(
    store: &Store,
    project_key: &str,
    actor: &str,
    reason: &str,
) -> Result<usize, ExclusionReject> {
    let key = project_key.trim();
    if key.is_empty() {
        return Err(ExclusionReject::EmptyKey);
    }
    let who = actor.trim();
    if who.is_empty() {
        return Err(ExclusionReject::EmptyActor);
    }
    let why = reason.trim();
    if why.is_empty() {
        return Err(ExclusionReject::EmptyReason);
    }
    let now = now_iso_pub();
    let n = store
        .conn()
        .execute(
            "UPDATE project_exclusion SET restored_at=?2, restore_actor=?3, restore_reason=?4
              WHERE project_key=?1 AND restored_at IS NULL",
            params![key, now, who, why],
        )
        .map_err(|e| ExclusionReject::Db(e.to_string()))?;
    Ok(n)
}

/// 排除登记列表（`include_restored=false` 只看生效中的）。
pub fn list_exclusions(store: &Store, include_restored: bool) -> Result<Vec<ProjectExclusion>, StoreError> {
    let conn = store.conn();
    let sql = if include_restored {
        "SELECT * FROM project_exclusion ORDER BY created_at DESC"
    } else {
        "SELECT * FROM project_exclusion WHERE restored_at IS NULL ORDER BY created_at DESC"
    };
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([], |r| row_to_exclusion(r))?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// 某项目键当前生效的排除登记。
pub fn active_exclusion_of(store: &Store, project_key: &str) -> Result<Option<ProjectExclusion>, StoreError> {
    let conn = store.conn();
    let mut stmt = conn.prepare(
        "SELECT * FROM project_exclusion WHERE project_key=?1 AND restored_at IS NULL
          ORDER BY created_at DESC LIMIT 1",
    )?;
    let mut rows = stmt.query(params![project_key.trim()])?;
    if let Some(r) = rows.next()? {
        return Ok(Some(row_to_exclusion(r)?));
    }
    Ok(None)
}

/// 生效中的排除项目键集合（壳层据此重建 `intel_state.json` 的运行期名单）。
pub fn active_exclusion_keys(store: &Store) -> Result<Vec<String>, StoreError> {
    Ok(list_exclusions(store, false)?.into_iter().map(|r| r.project_key).collect())
}

// ───────────────── 附件白名单解析（A14） ─────────────────

/// 附件路径拒绝原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathReject {
    Empty,
    Absolute,
    Traversal,
    OutsideRoot,
    Missing,
    NotFile,
}

impl PathReject {
    pub fn code(&self) -> &'static str {
        match self {
            PathReject::Empty => "E_PATH_EMPTY",
            PathReject::Absolute => "E_PATH_ABSOLUTE",
            PathReject::Traversal => "E_PATH_TRAVERSAL",
            PathReject::OutsideRoot => "E_PATH_OUTSIDE",
            PathReject::Missing => "E_FILE_MISSING",
            PathReject::NotFile => "E_NOT_FILE",
        }
    }
    pub fn reason(&self) -> String {
        match self {
            PathReject::Empty => "附件路径为空".into(),
            PathReject::Absolute => "拒绝绝对路径：附件只按数据目录内的相对路径解析".into(),
            PathReject::Traversal => "拒绝含 .. 的路径：附件只允许数据目录内一层相对路径".into(),
            PathReject::OutsideRoot => "拒绝越界路径：解析结果不在附件目录内".into(),
            PathReject::Missing => "附件文件不存在".into(),
            PathReject::NotFile => "附件路径不是普通文件".into(),
        }
    }
}

/// 把**相对路径**解析到 `root` 之下，并做三重校验：
/// ① 拒绝绝对路径；② 拒绝任何 `..` 组件；③ canonicalize 后必须仍以 root 开头。
///
/// A14：导出读图只走附件子目录白名单，不放开路径权限、不做全盘遍历。
pub fn resolve_within_root(root: &std::path::Path, rel: &str) -> Result<std::path::PathBuf, PathReject> {
    use std::path::{Component, Path};
    let rel = rel.trim();
    if rel.is_empty() {
        return Err(PathReject::Empty);
    }
    let p = Path::new(rel);
    if p.is_absolute() {
        return Err(PathReject::Absolute);
    }
    for c in p.components() {
        match c {
            Component::Normal(_) => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) | Component::CurDir => {
                return Err(PathReject::Traversal)
            }
        }
    }
    let joined = root.join(p);
    let canon_root = root.canonicalize().map_err(|_| PathReject::OutsideRoot)?;
    let canon = joined.canonicalize().map_err(|_| PathReject::Missing)?;
    if !canon.starts_with(&canon_root) {
        return Err(PathReject::OutsideRoot);
    }
    if !canon.is_file() {
        return Err(PathReject::NotFile);
    }
    Ok(canon)
}

// ───────────────── PNG 导出落盘（A10 / A13） ─────────────────

/// 导出文件名里禁止的字符（与前端 `/[\\/:*?"<>|]/g → "_"` 同一口径，后端再做一遍）。
pub fn sanitize_file_stem(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        let bad = matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
            || (ch as u32) < 0x20
            || ch == '\u{7f}';
        if bad {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let trimmed = out.trim().trim_matches('.').trim();
    let mut s = trimmed.to_string();
    if s.chars().count() > 120 {
        s = s.chars().take(120).collect();
    }
    if s.is_empty() {
        "项目".to_string()
    } else {
        s
    }
}

/// 文件名口径（A13）：`项目名-过程-YYYYMMDD.png`。
pub fn png_export_name(project_name: &str, ymd: &str) -> String {
    format!("{}-过程-{}.png", sanitize_file_stem(project_name), sanitize_file_stem(ymd))
}

/// 导出失败（带错误码，界面按码给文案、日志留 detail）。
#[derive(Debug, Clone, PartialEq)]
pub struct ExportError {
    pub code: &'static str,
    pub detail: String,
}

impl ExportError {
    fn new(code: &'static str, detail: impl Into<String>) -> Self {
        ExportError { code, detail: detail.into() }
    }
    pub fn reason(&self) -> String {
        format!("{}：{}", self.code, self.detail)
    }
}

/// PNG 上限（64 MB）：单张竖版长图远超正常的也就几 MB，超过说明参数或编码出了问题。
pub const PNG_MAX_BYTES: usize = 64 * 1024 * 1024;

/// 把 PNG 字节写到 `<root>/exports/<file_name>`，返回**绝对路径**（A10：界面可复制）。
///
/// 文件名只取 basename 的语义：含 `/` `\` `..` 一律拒绝（不做「截断成 basename」的宽容处理，
/// 因为静默改名会让用户以为落到了别的文件上）。
pub fn write_png_export(
    root: &std::path::Path,
    file_name: &str,
    bytes: &[u8],
) -> Result<std::path::PathBuf, ExportError> {
    let name = file_name.trim();
    if name.is_empty() {
        return Err(ExportError::new("E_NAME_EMPTY", "导出文件名不能为空"));
    }
    if name.contains('/') || name.contains('\\') || name.contains("..") {
        return Err(ExportError::new("E_NAME_ILLEGAL", format!("导出文件名非法：{name}")));
    }
    if !name.to_ascii_lowercase().ends_with(".png") {
        return Err(ExportError::new("E_NAME_EXT", format!("导出文件名必须以 .png 结尾：{name}")));
    }
    if bytes.is_empty() {
        return Err(ExportError::new("E_PNG_EMPTY", "PNG 内容为空（栅格化没有产出）"));
    }
    if bytes.len() > PNG_MAX_BYTES {
        return Err(ExportError::new(
            "E_PNG_TOO_LARGE",
            format!("PNG 体积 {} 字节超过上限 {} 字节", bytes.len(), PNG_MAX_BYTES),
        ));
    }
    let dir = root.join("exports");
    std::fs::create_dir_all(&dir)
        .map_err(|e| ExportError::new("E_WRITE_MKDIR", format!("创建导出目录失败：{e}")))?;
    let path = dir.join(name);
    std::fs::write(&path, bytes)
        .map_err(|e| ExportError::new("E_WRITE", format!("写入失败 {}：{e}", path.display())))?;
    let canon = path.canonicalize().map_err(|e| ExportError::new("E_WRITE", format!("路径规范化失败：{e}")))?;
    Ok(strip_verbatim(canon))
}

/// 去掉 Windows 的 verbatim 路径前缀。
///
/// `std::fs::canonicalize` 在 Windows 上返回的是 `\\?\C:\Users\…` 这种 verbatim 形式，
/// 而这个路径正是要**贴给用户去资源管理器里找文件**的。资源管理器地址栏不认 `\\?\`
/// 前缀（粘进去报「找不到」），于是用户会以为「导出没成功」——2026-12-19 用户截图就是这个：
/// 界面显示 `\\?\C:\Users\ASUS\AppData\Roaming\…-20261219.png`，文件其实已写好。
/// 这里统一还原成普通形式：`\\?\C:\x` → `C:\x`；`\\?\UNC\srv\share` → `\\srv\share`。
/// 非 Windows 平台（canonicalize 不带前缀）原样返回。
pub fn strip_verbatim(p: std::path::PathBuf) -> std::path::PathBuf {
    let s = p.to_string_lossy().to_string();
    if let Some(rest) = s.strip_prefix("\\\\?\\") {
        if let Some(unc) = rest.strip_prefix("UNC\\") {
            return std::path::PathBuf::from(format!("\\\\{}", unc));
        }
        return std::path::PathBuf::from(rest);
    }
    if let Some(rest) = s.strip_prefix("\\??\\") {
        return std::path::PathBuf::from(rest);
    }
    p
}

#[cfg(test)]
mod strip_verbatim_tests {
    use super::strip_verbatim;
    use std::path::PathBuf;

    #[test]
    fn 普通盘符路径去前缀() {
        let p = strip_verbatim(PathBuf::from("\\\\?\\C:\\Users\\ASUS\\AppData\\Roaming\\com.anhui.pr.workbench\\exports\\a.png"));
        assert_eq!(p.to_string_lossy(), "C:\\Users\\ASUS\\AppData\\Roaming\\com.anhui.pr.workbench\\exports\\a.png");
    }

    #[test]
    fn UNC_path_还原成双反斜杠() {
        let p = strip_verbatim(PathBuf::from("\\\\?\\UNC\\srv\\share\\a.png"));
        assert_eq!(p.to_string_lossy(), "\\\\srv\\share\\a.png");
    }

    #[test]
    fn 无前缀路径不变() {
        let p = strip_verbatim(PathBuf::from("C:\\Users\\a.png"));
        assert_eq!(p.to_string_lossy(), "C:\\Users\\a.png");
        let u = strip_verbatim(PathBuf::from("/tmp/exports/a.png"));
        assert_eq!(u.to_string_lossy(), "/tmp/exports/a.png");
    }
}
