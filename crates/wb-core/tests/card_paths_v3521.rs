//! v3.5.21 运行时验证：卡片直转待办 / 卡片直转跟踪。
//!
//! 用户 2026-12-19 的两条反馈留下了两个真实缺陷，本文件按公开接口跑到真实行为：
//!
//! ① 「这条信息需要转待办，并在待办内容里显示」
//!    缺陷：未进线索池（非核心命中/无两段证据）的项目在界面上被直接拦；即便派出去了，
//!    待办只带标题与下一步，项目本身（采购人 / 阶段 / 公告原文）不在待办里。
//! ② 「发现转跟踪也不能正常新建」
//!    缺陷 a：建档拿自然年兜底（2026），跟踪页按界面财年查（2027）→ 建了看不见；
//!    缺陷 b：建档被「标记成功数 > 0」挡住，快照滚动后恒为 0 → 永远建不了。
use rusqlite::params;
use wb_core::intel_store::{read_leads, todo_from_project};
use wb_core::lead_todo::{CardNodeSnapshot, CardSnapshot, LeadState};
use wb_core::project::{create_project, get_project, list_notes, track_card_project, ProjectDraft};
use wb_core::store::Store;

fn tmp_store(tag: &str) -> Store {
    let dir = std::env::temp_dir().join(format!(
        "wb-3521-card-{}-{}-{}",
        tag,
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    Store::open(&dir).expect("open store")
}

fn card() -> CardSnapshot {
    CardSnapshot {
        key: "k:五河县职业技术学校|无人机操控与维护专业实训室设备采购及安装项目".into(),
        title: "五河县职业技术学校无人机操控与维护专业实训室设备采购及安装项目".into(),
        org: "五河县职业技术学校".into(),
        area: "蚌埠市五河县".into(),
        budget: "128.60 万元".into(),
        stage: "招标公告".into(),
        latest_date: "2026-11-25".into(),
        url: "https://example.gov.cn/notice/1".into(),
        source: "主源（省市监管网 / 企业官网）".into(),
        hit_words: vec!["无人机".into(), "实训室".into()],
        nodes: vec![
            CardNodeSnapshot {
                title: "五河县职业技术学校无人机实训室设备采购及安装项目招标公告".into(),
                date: "2026-11-25".into(),
                stage: "招标公告".into(),
                url: "https://example.gov.cn/notice/1".into(),
                evidence: "采购人+项目名两段一致".into(),
            },
            CardNodeSnapshot {
                title: "五河县职业技术学校无人机实训室项目更正公告".into(),
                date: "2026-11-28".into(),
                stage: "更正公告".into(),
                url: "https://example.gov.cn/notice/2".into(),
                evidence: "同一采购人·同一项目名".into(),
            },
        ],
        origin_note: String::new(),
    }
}

/// 从 work_item 直接回读落库事实（不经过桌面壳的命令层）。
fn work_row(store: &Store, id: &str) -> (String, Option<String>, Option<String>, String) {
    store
        .conn()
        .query_row(
            "SELECT status, priority, planned_end_date, ext_json FROM work_item WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .expect("待办行必须已落库")
}

#[test]
fn card_todo_without_lead_row_carries_content_and_is_idempotent() {
    let store = tmp_store("todo");
    // 前提：库里**没有**这条线索行（正是界面上被硬拦的那类项目）
    assert!(read_leads(&store, None).unwrap().is_empty(), "夹具前提：无线索行");

    let c = card();
    let first = todo_from_project(
        &store,
        &c,
        "2026-12-19",
        "未分配池",
        Some("2026-12-26"),
        Some("P1"),
    )
    .expect("store ok")
    .expect("卡片直转必须成功（不再要求线索行）");

    // 内容：项目本身必须进待办，不只是标题
    let content = first.content.as_ref().expect("卡片直转必须带 content");
    assert_eq!(content.org, "五河县职业技术学校");
    assert_eq!(content.stage, "招标公告");
    assert_eq!(content.nodes.len(), 2, "两条公告都要带上");
    assert!(content.nodes[0].url.contains("notice/1"), "公告必须带原文链接");
    assert!(content.origin_note.contains("卡片直转"), "来源说明要写清楚是直转来的");

    // 冲抵：线索行被写成 todoed，且键就是卡片聚合键
    let leads = read_leads(&store, None).unwrap();
    assert_eq!(leads.len(), 1);
    assert_eq!(leads[0].state, LeadState::Todoed);
    assert_eq!(leads[0].dedup_key, c.dedup_key());

    // 落库：work_item 里有这一条，优先级/截止真的写进去了（旧版只写 flash、DB 是 NULL）
    let (status, pri, due, ext) = work_row(&store, &first.todo_id);
    assert_eq!(status, "待启动");
    // work_item.priority 有 CHECK(A/B/C)，P 档不得塞进列（会静默丢行）；原值在备注里
    assert_eq!(pri, None, "P 档不能写进 priority 列（CHECK 只认 A/B/C）");
    assert_eq!(due.as_deref(), Some("2026-12-26"), "截止必须真的落库");
    let extv: serde_json::Value = serde_json::from_str(&ext).expect("ext_json 必须是合法 JSON");
    assert_eq!(
        extv.get("intel_priority").and_then(|v| v.as_str()),
        Some("P1"),
        "优先级必须原样留住（列放不下就放备注，不能丢）"
    );
    let ic = extv.get("intel_card").expect("ext.intel_card 必须存在（待办内容的来源）");
    assert_eq!(ic.get("org").and_then(|v| v.as_str()), Some("五河县职业技术学校"));
    assert_eq!(
        ic.get("nodes").and_then(|v| v.as_array()).map(|a| a.len()),
        Some(2),
        "内容段要能逐条列出公告"
    );

    // 幂等：同一张卡再点一次不能派第二张待办
    let again = todo_from_project(&store, &c, "2026-12-19", "", None, None)
        .expect("store ok")
        .expect("重复点也必须给出同一张待办，而不是报错");
    assert_eq!(again.todo_id, first.todo_id, "重复点击必须复用同一条待办");
    assert_eq!(
        store.conn().query_row::<i64, _, _>("SELECT COUNT(*) FROM work_item", params![], |r| r.get(0)).unwrap(),
        1,
        "不得重复落库"
    );

    // 终态仍要拒：已忽略的项目不能靠「再点一次」复活
    let c2 = CardSnapshot {
        key: "k:某单位|某项目".into(),
        title: "某项目".into(),
        org: "某单位".into(),
        ..card()
    };
    todo_from_project(&store, &c2, "2026-12-19", "", None, None).unwrap().unwrap();
    // 终态由界面的「标记无关」写到 intel_lead.state='rejected'（Todoed 不能直接 transition 到
    // Rejected，所以这里直接改状态，模拟用户已废弃该项目之后的再点一次）
    store
        .conn()
        .execute(
            "UPDATE intel_lead SET state = 'rejected' WHERE dedup_key = ?1",
            params![c2.dedup_key()],
        )
        .unwrap();
    let rejected = todo_from_project(&store, &c2, "2026-12-19", "", None, None).unwrap();
    assert!(rejected.is_err(), "已忽略（终态）必须继续拒单");
    assert_eq!(rejected.err().unwrap(), wb_core::lead_todo::TodoReject::AlreadyRejected);
}

#[test]
fn track_card_project_uses_ui_fiscal_year_and_backfills_milestone() {
    let store = tmp_store("track");
    let c = card();

    // 建档：财年必须按界面传的 2027，而不是自然年 2026
    let out = track_card_project(&store, &c, 2027, "界面", "2026-12-19").expect("必须建档成功");
    assert!(!out.already_tracked);
    assert_eq!(out.project.fiscal_year, 2027, "财年必须取界面 YEAR（2027），否则跟踪页查不到");
    assert_eq!(out.project.name, c.title);
    assert_eq!(out.project.client.as_deref(), Some("五河县职业技术学校"));

    // 里程碑：一条，正文带公告明细
    let notes = list_notes(&store, &out.project.id).unwrap();
    assert_eq!(notes.len(), 1, "建档必须同时落一条里程碑（不能只有项目没有记录）");
    let body = notes[0].body.clone().unwrap_or_default();
    assert!(body.contains("notice/1"), "里程碑正文要带公告原文链接");
    assert!(body.contains("更正公告"), "里程碑正文要列出公告明细");

    // 幂等：再点一次不重复建档，也不重复写里程碑
    let again = track_card_project(&store, &c, 2027, "界面", "2026-12-19").expect("重复点击不得报错");
    assert!(again.already_tracked, "第二次必须识别为已跟踪");
    assert!(!again.backfilled, "里程碑已在，不应重复补写");
    assert_eq!(again.project.id, out.project.id, "不得新建第二个项目");
    assert_eq!(list_notes(&store, &again.project.id).unwrap().len(), 1);

    // 认领旧记录：旧版用自然年建出来的同名项目（2026、无里程碑）应被改正而不是另建
    let store2 = tmp_store("claim");
    let old = create_project(
        &store2,
        &ProjectDraft {
            name: c.title.clone(),
            client: Some(c.org.clone()),
            area: Some(c.area.clone()),
            stage: None,
            owner: None,
            summary: None,
            start_date: None,
            expect_end_date: None,
        },
        2026,
    )
    .expect("旧记录建档");
    let old_id = old.project.id.clone();
    let claimed = track_card_project(&store2, &c, 2027, "界面", "2026-12-19").expect("必须认领而不是报重复");
    assert!(claimed.already_tracked, "同名同采购人必须按已跟踪处理");
    assert_eq!(claimed.project.id, old_id, "必须复用旧项目，不能另建一条");
    assert!(claimed.fiscal_year_realigned, "错财年必须被改正");
    let healed = get_project(&store2, &old_id).unwrap().unwrap();
    assert_eq!(healed.fiscal_year, 2027, "旧记录财年必须已改到 2027");
    assert_eq!(list_notes(&store2, &old_id).unwrap().len(), 1, "旧记录必须补上里程碑");
}
