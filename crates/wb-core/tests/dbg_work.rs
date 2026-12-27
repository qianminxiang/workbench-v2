// 临时诊断：卡片直转待办后 work_item 表的真实内容
use rusqlite::params;
use wb_core::intel_store::todo_from_project;
use wb_core::lead_todo::{CardNodeSnapshot, CardSnapshot};
use wb_core::store::Store;

#[test]
fn dump_work_item() {
    let dir = std::env::temp_dir().join(format!("wb-dbg-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let store = Store::open(&dir).expect("open");
    let c = CardSnapshot {
        key: "k:甲|乙".into(),
        title: "乙".into(),
        org: "甲".into(),
        area: "丙".into(),
        budget: "1 万".into(),
        stage: "招标公告".into(),
        latest_date: "2026-11-25".into(),
        url: "https://x/1".into(),
        source: "主源".into(),
        hit_words: vec!["无人机".into()],
        nodes: vec![CardNodeSnapshot {
            title: "乙招标公告".into(),
            date: "2026-11-25".into(),
            stage: "招标公告".into(),
            url: "https://x/1".into(),
            evidence: "两段一致".into(),
        }],
        origin_note: String::new(),
    };
    let t = todo_from_project(&store, &c, "2026-12-19", "", Some("2026-12-26"), Some("P1"))
        .expect("store")
        .expect("ok");
    println!("TODO_ID={}", t.todo_id);
    println!("TODO_JSON={}", serde_json::to_string(&t).unwrap());
    let conn = store.conn();
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM work_item", params![], |r| r.get(0)).unwrap();
    println!("WORK_ITEM_ROWS={n}");
    let mut st = conn.prepare("SELECT id, fiscal_year, seq_no, status FROM work_item").unwrap();
    let rows: Vec<String> = st
        .query_map(params![], |r| {
            Ok(format!(
                "{}|{}|{}|{}",
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?
            ))
        })
        .unwrap()
        .filter_map(|x| x.ok())
        .collect();
    println!("ROWS={rows:?}");
}
