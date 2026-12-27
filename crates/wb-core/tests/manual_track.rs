//! v3.5.4 手动档案转跟踪 / 项目级排除 / 过程 PNG 落盘 —— 数据层验收用例。
//!
//! 对应用户验收条目：A1/A2（建档字段与自动里程碑）、A4（幂等与两个反向用例）、
//! A7（阶段变更里程碑）、A6（排除审计 / 判别位 / 恢复）、A13（文件名 sanitize 与
//! 无内容拒绝）、A14（路径白名单解析）。
//!
//! 每条用例都直接打 wb_core 的公开函数（与 Tauri 命令层调用的是同一批实现），
//! 不经过 UI，因此这里绿 = 数据层行为是真的，界面只是它的呈现。

use wb_core::project::{
    find_tracked_by_manual, heal_manual_milestones, list_exclusions, list_manual_tracked, list_notes,
    list_projects,
    png_export_name, record_exclusion, resolve_within_root, restore_exclusion, soft_delete_note,
    track_manual_project, update_project, write_png_export,
    ManualTrackInput, ProjectDraft, ExclusionReject, Stage, SRC_ANNOUNCEMENT, SRC_MANUAL,
};
use wb_core::store::Store;

fn tmp_store(tag: &str) -> Store {
    let dir = std::env::temp_dir().join(format!("wb-manual-{}-{}", tag, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    Store::open(&dir).expect("open store")
}

fn input(manual_id: &str, name: &str, buyer: &str) -> ManualTrackInput {
    ManualTrackInput {
        manual_id: manual_id.into(),
        project_name: name.into(),
        buyer: buyer.into(),
        area: Some("安徽 · 阜阳".into()),
        budget: Some("128 万".into()),
        note: Some("乡镇走访获得线索".into()),
        lead_source: Some("乡镇走访".into()),
        expect_method: Some("竞争性磋商".into()),
    }
}

// ── A1 / A2：建档字段带入 + 自动一条「手动建档」里程碑 ─────────────────────
#[test]
fn a1_a2_track_creates_project_with_archive_fields_and_milestone() {
    let store = tmp_store("a1a2");
    let out = track_manual_project(&store, &input("mp:111", "阜阳某院检验设备", "阜阳市人民医院"), 2026, "tester", "2026-12-15")
        .expect("转跟踪不应被拦截");

    // A1：客户 / 地区 / 简介带入，阶段筹备中，财年当年
    let p = &out.project;
    assert_eq!(p.name, "阜阳某院检验设备");
    assert_eq!(p.client.as_deref(), Some("阜阳市人民医院"), "客户 = 档案 buyer");
    assert_eq!(p.area.as_deref(), Some("安徽 · 阜阳"), "地区带入");
    assert_eq!(p.stage, "planned", "阶段默认筹备中");
    assert_eq!(p.fiscal_year, 2026, "财年 = 传入当年");
    let s = p.summary.clone().unwrap_or_default();
    assert!(s.contains("手动建档"), "简介标注来源：{s}");
    assert!(s.contains("128 万"), "简介含预算：{s}");
    assert!(s.contains("乡镇走访获得线索"), "简介含录入备注：{s}");

    // A9：来源关联字段可从 ext_json 读回（这条 assert 就是「字段回得来」的证据）
    let ext: serde_json::Value = serde_json::from_str(&p.ext_json).expect("ext_json 必须是 JSON 对象");
    assert_eq!(ext["source_type"], "manual");
    assert_eq!(ext["manual_id"], "mp:111");
    assert_eq!(ext["budget"], "128 万");
    assert_eq!(ext["lead_source"], "乡镇走访");
    assert_eq!(ext["expect_method"], "竞争性磋商");
    assert_eq!(out.idempotency_key, "mp:111");
    assert_eq!(out.dedup_key, wb_core::intel_key::aggregate_key("阜阳市人民医院", "阜阳某院检验设备").key);

    // A2：恰好一条 milestone，body 六要素齐全，日期 = 当天
    let notes = list_notes(&store, &p.id).expect("list notes");
    assert_eq!(notes.len(), 1, "建档即留痕：应恰好 1 条记录");
    let n = &notes[0];
    assert_eq!(n.kind, "milestone");
    assert_eq!(n.occurred_at.chars().take(10).collect::<String>(), "2026-12-15");
    assert_eq!(n.title.as_deref(), Some("手动建档"));
    for frag in ["来源：手动建档", "采购人：阜阳市人民医院", "预算：128 万", "录入备注：乡镇走访获得线索", "线索来源：乡镇走访", "预计采购方式：竞争性磋商"] {
        let body = n.body.clone().unwrap_or_default();
        assert!(body.contains(frag), "里程碑正文缺「{frag}」：{body}");
    }
}

// ── A4：幂等 + 两个反向用例（禁止只比名称）──────────────────────────────
#[test]
fn a4_idempotent_same_manual_id_creates_nothing_new() {
    let store = tmp_store("a4-idem");
    let i1 = input("mp:222", "重复点击不能建第二个", "某县医院");
    let a = track_manual_project(&store, &i1, 2026, "tester", "2026-12-15").expect("first ok");
    let b = track_manual_project(&store, &i1, 2026, "tester", "2026-12-16").expect("second ok");
    assert!(!a.already_tracked);
    assert!(b.already_tracked, "同一 manual_id 第二次必须判已存在");
    assert_eq!(a.project.id, b.project.id, "不得建立第二个项目");
    assert!(b.note.is_none(), "幂等命中不得写第二条建档记录");
    assert_eq!(list_notes(&store, &a.project.id).unwrap().len(), 1, "记录仍只有 1 条");
    // 情报侧映射只有一条（A5 的数据来源）
    let links = list_manual_tracked(&store).unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].manual_id, "mp:222");
}

#[test]
fn a4_same_name_same_buyer_is_rejected() {
    let store = tmp_store("a4-same");
    let a = track_manual_project(&store, &input("mp:301", "同名项目", "同一家医院"), 2026, "tester", "2026-12-15").unwrap();
    // 换 manual_id（不同档案）但同名同采购人 → 归一化键相同 → 必拒
    let err = track_manual_project(&store, &input("mp:302", "同名项目", "同一家医院"), 2026, "tester", "2026-12-15")
        .expect_err("同名同客户必须被拒");
    assert!(matches!(err, wb_core::project::ProjectReject::DuplicateName(_)), "应为 DuplicateName：{err:?}");
    assert_eq!(list_notes(&store, &a.project.id).unwrap().len(), 1, "被拒不得留下第二条记录");
}

#[test]
fn a4_same_name_different_buyer_is_allowed() {
    let store = tmp_store("a4-diff");
    let a = track_manual_project(&store, &input("mp:401", "同名项目", "甲医院"), 2026, "tester", "2026-12-15").unwrap();
    let b = track_manual_project(&store, &input("mp:402", "同名项目", "乙医院"), 2026, "tester", "2026-12-15")
        .expect("同名不同客户必须允许（名称字符串不是唯一键）");
    assert_ne!(a.project.id, b.project.id);
    assert_ne!(a.dedup_key, b.dedup_key, "两个归一化键必须不同");
}

// ── A7：阶段变更写 milestone ─────────────────────────────────────────────
#[test]
fn a7_stage_change_writes_milestone() {
    let store = tmp_store("a7");
    let out = track_manual_project(&store, &input("mp:501", "阶段变更项目", "丙医院"), 2026, "tester", "2026-12-15").unwrap();
    let before = list_notes(&store, &out.project.id).unwrap().len();

    let mut d = ProjectDraft::default();
    d.name = "阶段变更项目".into();
    d.client = Some("丙医院".into());
    d.stage = Some(Stage::Active);
    update_project(&store, &out.project.id, &d, "tester").expect("改阶段应成功");

    let notes = list_notes(&store, &out.project.id).unwrap();
    assert_eq!(notes.len(), before + 1, "阶段变更应追加一条记录");
    let added = notes.iter().find(|n| n.title.as_deref() == Some("阶段变更"))
        .expect("阶段变更记录必须存在");
    assert_eq!(added.kind, "milestone");
    assert_eq!(added.body.as_deref(), Some("阶段：筹备中 → 推进中"), "正文按中文阶段名");
}

// ── A6：排除审计 / 判别位 / 恢复 ────────────────────────────────────────
#[test]
fn a6_exclusion_requires_source_type_and_audits_then_restores() {
    let store = tmp_store("a6");
    // 空项目键拒
    let e = record_exclusion(&store, "  ", SRC_MANUAL, "无关", "tester").expect_err("空键必拒");
    assert_eq!(e.code(), "E_EXCL_KEY");
    // 判别位必须显式（不接受空 / 未知值）——不以「无目标键」当哨兵
    let e = record_exclusion(&store, "mp:601", "", "无关", "tester").expect_err("空 source_type 必拒");
    assert_eq!(e.code(), "E_EXCL_SOURCE_TYPE");
    let e = record_exclusion(&store, "mp:601", "unknown", "无关", "tester").expect_err("未知 source_type 必拒");
    assert_eq!(e.code(), "E_EXCL_SOURCE_TYPE");
    assert!(matches!(e, ExclusionReject::BadSourceType(_)), "应为 BadSourceType：{e:?}");
    // 正常登记：审计四要素齐全
    let row = record_exclusion(&store, "mp:601", SRC_MANUAL, "不跟踪了", "tester").expect("登记成功");
    assert_eq!(row.source_type, "manual");
    assert_eq!(row.reason, "不跟踪了");
    assert_eq!(row.actor, "tester");
    assert!(!row.created_at.is_empty());
    assert!(row.restored_at.is_none());
    // 幂等：同一键再次登记不产生第二条审计行
    let row2 = record_exclusion(&store, "mp:601", SRC_MANUAL, "重复点", "tester").expect("幂等");
    assert_eq!(row.id, row2.id);
    assert_eq!(list_exclusions(&store, false).unwrap().len(), 1);
    // 恢复：只置恢复位，审计行仍在（可查）
    let n = restore_exclusion(&store, "mp:601", "tester", "还想跟").expect("恢复成功");
    assert_eq!(n, 1);
    assert_eq!(list_exclusions(&store, false).unwrap().len(), 0, "生效中的列表应隐藏");
    let all = list_exclusions(&store, true).unwrap();
    assert_eq!(all.len(), 1, "历史（含已恢复）仍可查，审计不删");
    assert!(all[0].restored_at.is_some());
    assert_eq!(all[0].reason, "不跟踪了", "恢复不改写原原因");
    // 公告侧判别位同样可用（A8 的共存前提）
    let ann = record_exclusion(&store, "code:abc", SRC_ANNOUNCEMENT, "条目级忽略入口", "ui").expect("公告侧登记");
    assert_eq!(ann.source_type, "announcement");
}

// ── A14：附件路径只认附件子目录白名单 ──────────────────────────────────
#[test]
fn a14_resolve_within_root_rejects_escape() {
    let dir = std::env::temp_dir().join(format!("wb-path-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("attachments/ab")).unwrap();
    std::fs::write(dir.join("attachments/ab/x.png"), b"png").unwrap();
    std::fs::write(dir.join("secret.txt"), b"s").unwrap();

    assert_eq!(resolve_within_root(&dir, "/etc/passwd").unwrap_err().code(), "E_PATH_ABSOLUTE");
    assert_eq!(resolve_within_root(&dir, "../secret.txt").unwrap_err().code(), "E_PATH_TRAVERSAL");
    assert_eq!(resolve_within_root(&dir, "attachments/../../secret.txt").unwrap_err().code(), "E_PATH_TRAVERSAL");
    // 白名单内的真实文件可解析
    let ok = resolve_within_root(&dir, "attachments/ab/x.png").expect("白名单内应可解析");
    assert!(ok.ends_with("x.png"));
    // 不存在的条目如实报缺失，不猜路径
    assert_eq!(resolve_within_root(&dir, "attachments/zz/none.png").unwrap_err().code(), "E_FILE_MISSING");
}

// ── A13：文件名 sanitize + 落盘 + 拒绝规则 ──────────────────────────────
#[test]
fn a13_png_name_and_write_rules() {
    assert_eq!(png_export_name("阜阳/某院:检验*设备?", "20261215"), "阜阳_某院_检验_设备_-过程-20261215.png");
    let dir = std::env::temp_dir().join(format!("wb-png-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    assert_eq!(write_png_export(&dir, "", b"x").unwrap_err().code, "E_NAME_EMPTY");
    assert_eq!(write_png_export(&dir, "a/b.png", b"x").unwrap_err().code, "E_NAME_ILLEGAL");
    assert_eq!(write_png_export(&dir, "a.png", b"").unwrap_err().code, "E_PNG_EMPTY");
    assert_eq!(write_png_export(&dir, "a.jpg", b"x").unwrap_err().code, "E_NAME_EXT");

    // 真落盘：绝对路径 + 内容逐字节一致 + 落在 exports 子目录
    let path = write_png_export(&dir, "阜阳某院-过程-20261215.png", b"\x89PNG\r\n\x1a\n-rest").expect("落盘成功");
    assert!(path.is_absolute(), "必须返回绝对路径（界面可复制）：{path:?}");
    assert!(path.parent().unwrap().ends_with("exports"));
    assert_eq!(std::fs::read(&path).unwrap(), b"\x89PNG\r\n\x1a\n-rest");
    let _ = std::fs::remove_dir_all(&dir);
}

// ── A8 的数据层一侧：项目级排除不影响条目级判定入口的存在 ────────────────
#[test]
fn a8_project_exclusion_and_item_verdict_coexist_in_storage() {
    let store = tmp_store("a8");
    // 项目级排除（新表）
    record_exclusion(&store, "code:zzz", SRC_ANNOUNCEMENT, "项目级无关", "ui").unwrap();
    // 条目级判定仍走既有 intel_state 通道（这里用 intel 模块的公开状态面验证存储没被替换）
    let mut state = wb_core::intel::IntelState::default();
    wb_core::intel::set_verdict(&mut state, "site|https://a", wb_core::intel::Relevance::Excluded);
    assert_eq!(state.overrides.len(), 1, "条目级 ignore 记录仍然落得下（未被项目级排除替代）");
    // 两者互不覆盖：新表里的行不含条目级键
    let rows = list_exclusions(&store, true).unwrap();
    assert_eq!(rows.len(), 1);
    assert_ne!(rows[0].project_key, "site|https://a");
}

// ── v3.5.5 回归 · 缺陷现场：项目已建档、河流里却没有记录 ─────────────────────
//
// 用户 2026-12-17 反馈「点击转跟踪后，河流没有任何记录更新」。现场是
// 「项目在 + 手动/已转跟踪两个徽标 + 河流『已有 1 个项目建档，还没有过程动作』」。
// v3.5.4 的建档与写里程碑是两条独立语句：里程碑写入失败时项目已提交，而幂等
// 分支与界面早返回让这个半截状态永远补不回来。下面两条用例钉住修复后的口径。
#[test]
fn v355_retrack_backfills_missing_milestone_instead_of_saying_nothing_to_do() {
    let store = tmp_store("v355backfill");
    let first = track_manual_project(
        &store,
        &input("mp:bf1", "阜阳市一网统飞项目", "阜阳市数据资源管理局"),
        2026,
        "tester",
        "2026-12-15",
    )
    .expect("首次转跟踪应成功");
    assert_eq!(first.note.as_ref().and_then(|n| n.title.clone()).as_deref(), Some("手动建档"));
    assert_eq!(list_notes(&store, &first.project.id).unwrap().len(), 1, "首次应落一条里程碑");

    // 把里程碑软删，模拟「项目已提交、里程碑没留下」的半截状态
    let victim = list_notes(&store, &first.project.id).unwrap()[0].id.clone();
    assert!(soft_delete_note(&store, &victim, "tester").unwrap());
    assert!(list_notes(&store, &first.project.id).unwrap().is_empty());

    // 再点一次转跟踪：不得只说「不重复建档」，必须把缺的里程碑补回去
    let second = track_manual_project(
        &store,
        &input("mp:bf1", "阜阳市一网统飞项目", "阜阳市数据资源管理局"),
        2026,
        "tester",
        "2026-12-16",
    )
    .expect("幂等命中不应报错");
    assert!(second.already_tracked, "同一档案不得建第二个项目");
    assert_eq!(second.project.id, first.project.id, "项目必须是同一个");
    assert!(second.backfilled, "缺里程碑时再次转跟踪必须如实回报「已补记」");
    let healed = list_notes(&store, &second.project.id).unwrap();
    assert_eq!(healed.len(), 1, "补记后有效里程碑仍是一条，不重复堆积");
    assert_eq!(healed[0].title.as_deref(), Some("手动建档"));
    assert!(
        healed[0].occurred_at.starts_with("2026-12-16"),
        "补记按本次传入的本地日期落库（不是 UTC 日期）：{}",
        healed[0].occurred_at
    );

    // 第三次：里程碑确实在 → 不补记、不重复
    let third = track_manual_project(
        &store,
        &input("mp:bf1", "阜阳市一网统飞项目", "阜阳市数据资源管理局"),
        2026,
        "tester",
        "2026-12-17",
    )
    .unwrap();
    assert!(third.already_tracked && !third.backfilled && third.note.is_none());
    assert_eq!(list_notes(&store, &third.project.id).unwrap().len(), 1);
}

#[test]
fn v355_create_is_atomic_no_half_project_when_milestone_fails() {
    let store = tmp_store("v355atomic");
    // 非法发生日期让里程碑写入必然失败（与真实写库失败同一路径：写记录这一步报错）
    let bad = track_manual_project(
        &store,
        &input("mp:at1", "原子性反证项目", "某某采购人"),
        2026,
        "tester",
        "2026-2-30",
    );
    assert!(bad.is_err(), "非法发生日期必须被拒绝：{:?}", bad.err());
    // 关键：项目也不得残留。v3.5.4 先提交项目再写记录，失败后会留下「有项目、没记录」
    assert!(
        find_tracked_by_manual(&store, "mp:at1").unwrap().is_none(),
        "写里程碑失败时不得留下半截项目（建档与里程碑必须同一事务）"
    );
    assert!(
        list_manual_tracked(&store).unwrap().is_empty(),
        "失败路径不得产生任何手动跟踪项目"
    );

    // 同一份档案换个合法日期重来，应正常建档（失败没有把状态弄脏）
    let ok = track_manual_project(
        &store,
        &input("mp:at1", "原子性反证项目", "某某采购人"),
        2026,
        "tester",
        "2026-12-17",
    )
    .expect("日期合法后应可正常建档");
    assert!(!ok.already_tracked);
    assert_eq!(list_notes(&store, &ok.project.id).unwrap().len(), 1);
}

#[test]
fn v355_startup_heal_reports_counts_and_is_idempotent() {
    let store = tmp_store("v355heal");
    let a = track_manual_project(&store, &input("mp:h1", "愈合项目甲", "采购人甲"), 2026, "tester", "2026-12-10")
        .unwrap();
    let victim = list_notes(&store, &a.project.id).unwrap()[0].id.clone();
    soft_delete_note(&store, &victim, "tester").unwrap();

    let (realigned, healed, failed) = heal_manual_milestones(&store, "tester", "2026-12-17").unwrap();
    assert_eq!((healed, failed), (1, 0), "一个缺里程碑的手动项目应补记一条");
    assert_eq!(realigned, 1, "按自然年 2026 建档的手动项目应对齐到产品财年");
    assert_eq!(list_notes(&store, &a.project.id).unwrap().len(), 1);

    // 再跑一次：已经补齐 → 0 动作（幂等，不会每次启动都长出一条）
    let (realigned2, healed2, failed2) = heal_manual_milestones(&store, "tester", "2026-12-17").unwrap();
    assert_eq!((realigned2, healed2, failed2), (0, 0, 0));
    assert_eq!(list_notes(&store, &a.project.id).unwrap().len(), 1);
}

// 缺陷现场二：跟踪页按产品财年查，「按自然年建档的手动项目」在库里却查不到。
// 用户实测（v3.5.5 装好仍复现）：跟踪页只有一条公告聚合项目，手动项目不出现。
#[test]
fn v355_manual_project_wrong_fiscal_year_is_invisible_then_realigned_and_visible() {
    let store = tmp_store("v355fy");
    // 模拟 v3.5.4 的兜底：建档用自然年 2026，而跟踪页查询用产品财年
    let a = track_manual_project(&store, &input("mp:fy1", "阜阳市一网统飞项目", "阜阳市数据资源管理局"), 2026, "tester", "2026-12-15")
        .unwrap();
    assert_eq!(a.project.fiscal_year, 2026);

    let listed_before = list_projects(&store, wb_core::FISCAL_YEAR, false).unwrap();
    assert!(
        listed_before.iter().all(|d| d.project.id != a.project.id),
        "财年不对的手动项目在跟踪页确实查不到（这就是用户看到的现象）"
    );

    heal_manual_milestones(&store, "tester", "2026-12-17").unwrap();

    let listed_after = list_projects(&store, wb_core::FISCAL_YEAR, false).unwrap();
    assert!(
        listed_after.iter().any(|d| d.project.id == a.project.id),
        "自愈把财年归到产品财年后，跟踪页必须能看到该项目"
    );
    assert_eq!(list_notes(&store, &a.project.id).unwrap().len(), 1, "里程碑仍在");
}
