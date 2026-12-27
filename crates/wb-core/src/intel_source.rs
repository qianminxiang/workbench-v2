//! v2.3.0 应用内直连抓取：**各源 fetch 适配器接线** + **标题初筛 / 正文复核两级命中**。
//!
//! 本模块回答三个此前悬空的问题（用户 2026-11-05 拍板的需求②③，以及「适配器未接线」的未竟项）：
//!
//! 1. **Epoint 同族只查标题会漏** —— 需求②的根因不在解析，在请求参数：`fields:"title"`
//!    只让服务端在标题里匹配 `wd`。实测六安同一窗口 `fields=title` → 22 条、
//!    `fields=title;content` → 70 条，漏 48 条（2026-11-05 本单实测）。
//!    但「命中正文」不等于「该进线索池」：正文里出现「无人机」可能只是把无人机当辅助工具
//!    （航拍/巡线），因此**服务端放宽召回、客户端仍要分级判定**——这就是两级命中：
//!    标题命中 → 直接进；仅正文命中 → 必须再过农业加分词复核才升级，否则落 Suspect。
//! 2. **池州 / 芜湖是非 Epoint 站** —— 此前一律 `ParseError("适配器待第二批逐站验证实现")`。
//!    本轮逐站解出真实接口（池州 `POST /front/search/list` 需 `page`/`rows`/`searchKey`
//!    三段式 JSON；芜湖官方 `.NET API` 在沙箱出口层 502，按 NeedsCredential/不可达如实标注）。
//! 3. **企业官网（普农 pjwnc.com）与聚合站（乙方宝）** —— 前者是主源（首发方），
//!    后者是辅源（不披露出处）。二者都是 HTML，但抽取方式与入库去向不同，
//!    因此用 [`SourceKind`] 区分而不是塞进 Epoint 适配器。

use crate::intel::{
    classify, clean_text, ensure_not_blocked, head_chars, FetchFail, FetchStatus, Http, IntelItem,
    Relevance, SiteSpec, DIAG_BODY_CHARS, FETCH_TIMEOUT_SECS,
};
use serde::{Deserialize, Serialize};
use std::time::Duration;

// ─────────────────────────────────────────────────────────────────────────
// 源类型：决定「怎么抓」与「进哪个池」
// ─────────────────────────────────────────────────────────────────────────
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    /// Epoint 同族全文检索接口（16 地市中 13 站可用，含宿州双层包装）
    EpointFulltext,
    /// 池州自有 JSON 检索接口（无日期参数，须本地按 publishTime 过滤）
    ChizhouJson,
    /// 芜湖独立 .NET API（仅标题式检索）
    WuhuDotNet,
    /// 企事业单位官网 CMS（普农 pjwnc.com 一类）：**主源**，公告首发方
    EnterpriseCms,
    /// 招标聚合站（乙方宝一类）：**辅源**，只作初筛，不独立成线索
    AggregatorHtml,
    /// 地市门户首页栏目块（阜阳、淮南 2025 年改版后一类）：
    /// 栏目页为前端渲染 / 列表接口带验证码，但**首页栏目块与详情页是纯静态 HTML**，
    /// 详情地址里自带 `/<YYYYMMDD>/`，故以首页为列表源、按栏目号白名单取条目。
    CityHome,
    /// 地市农业农村局「通知公告 / 公示公告」栏目（v3.5.27 新接入 7 站）：
    /// 服务端渲染列表 + 静态详情页，正文必须逐条进详情取（栏目页只有标题）。
    /// 与 CityHome 的区别：这里是**栏目页**而不是首页栏目块，无需栏目号白名单。
    GovAgri,
}

impl SourceKind {
    /// 该源是否可以独立产生线索。
    ///
    /// 只由**源的性质**决定，不由抓取成败决定：企业官网虽然是 HTML，但它是公告首发方，
    /// 因此是主源；聚合站即使字段更全也永不独立成线索（去重口径 §3）。
    pub fn is_primary(self) -> bool {
        !matches!(self, SourceKind::AggregatorHtml)
    }

    /// 是否需要「进正文」——决定抓取时是否多打一次详情页请求。
    ///
    /// Epoint / 池州 / 芜湖的检索接口**本身就回正文**（实测 content 字段 503 字节起），
    /// 不必二次请求；企业官网与聚合站的列表页只有标题，正文要逐条进详情页取。
    pub fn needs_detail_fetch(self) -> bool {
        matches!(
            self,
            SourceKind::EnterpriseCms
                | SourceKind::AggregatorHtml
                | SourceKind::CityHome
                | SourceKind::GovAgri
        )
    }
}

/// 站点 id → 源类型。注册表不新增字段，避免与既有 20 项 SiteSpec 字面量冲突。
pub fn kind_of(site_id: &str) -> SourceKind {
    if site_id.starts_with("gov_") {
        // v3.5.27：地市农业农村局公示栏目（gov_huaibei … gov_chuzhou 七站）
        return SourceKind::GovAgri;
    }
    match site_id {
        "chizhou" => SourceKind::ChizhouJson,
        "wuhu" => SourceKind::WuhuDotNet,
        // 本次随需求③新登记的企业官网源
        "pjwnc" => SourceKind::EnterpriseCms,
        // 需求①聚合站辅助层
        "yibao" => SourceKind::AggregatorHtml,
        // 皖北两市 2025 改版站点：栏目页前端渲染 / 列表接口带验证码，改由首页栏目块取条目
        "fuyang" | "huainan" => SourceKind::CityHome,
        _ => SourceKind::EpointFulltext,
    }
}

// ─────────────────────────────────────────────────────────────────────────
// 两级命中：标题初筛 + 正文复核（需求②的核心）
// ─────────────────────────────────────────────────────────────────────────
/// 命中级别。**决定该条目是「进线索池」还是「只进正文复核候选」**。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HitLevel {
    /// 标题命中主题词（且通过分类判定）：直接进
    Title,
    /// 标题不含主题词，正文含主题词 + 农业加分词：复核通过，升级进
    /// （普农 TLTRZB【2026】074 即此类：标题只有「无人机」，正文有 植保/施肥/撒播/田间/病虫害）
    BodyVerified,
    /// 正文含主题词但没有农业加分词：疑似（进 Suspect，可人工改判，不静默丢弃）
    BodyWeak,
    /// 两级都没命中：无关
    None,
}

impl HitLevel {
    pub fn label(&self) -> &'static str {
        match self {
            HitLevel::Title => "标题命中",
            HitLevel::BodyVerified => "正文复核命中",
            HitLevel::BodyWeak => "仅正文弱命中",
            HitLevel::None => "未命中",
        }
    }

    /// 是否进入线索池（Title / BodyVerified）。BodyWeak 进 Suspect 待人工改判。
    pub fn enters_pool(&self) -> bool {
        matches!(self, HitLevel::Title | HitLevel::BodyVerified)
    }
}

/// 两级命中判定结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TwoStageHit {
    pub level: HitLevel,
    /// 判定依据（逐词列出，结报要「给出命中依据」，不能只给结论）
    pub reasons: Vec<String>,
    /// 复用 `classify` 的相关性结论，避免词表在两处漂移
    pub relevance: Relevance,
}

/// 标题初筛 + 正文关键词复核。
///
/// 与 [`crate::intel::classify`] 的关系：`classify` 只看「主题词 + 加分词 + 排除词」，
/// 不区分命中位置；这里补的是**位置维度**——标题命中是强信号（招标方自己写了主题），
/// 正文命中是弱信号（可能只是把无人机当辅助工具提及），必须加农业词复核才升级。
pub fn two_stage(title: &str, body: &str) -> TwoStageHit {
    let (relevance, mut reasons) = classify(title, body);
    let title_theme = crate::intel::THEME_WORDS.iter().any(|w| title.contains(w));
    // 标题里的农业语义（决定「标题本身是否已经足够」）
    let title_plus: Vec<&str> = crate::intel::PLUS_WORDS.iter().copied().filter(|w| title.contains(w)).collect();
    // 正文（含标题，因为 classify 也是拼接判定）里的农业语义
    let full = format!("{}{}", title, body);
    let body_plus: Vec<&str> = crate::intel::PLUS_WORDS.iter().copied().filter(|w| full.contains(w)).collect();

    let level = if title_theme && !title_plus.is_empty() {
        // 标题自己就写清了「农业 + 无人机」——最强的信号，直接进
        HitLevel::Title
    } else if title_theme {
        // 标题只有主题词、没有农业语义（**普农件的真实形态**：标题「…综合农事服务中心无人机采购项目」，
        // 没有「农业/植保/农田」，只有正文里才有 植保/施肥/撒播/田间/病虫害）。
        // 此时不能凭标题就判 Core——「无人机采购」也可能是航拍/巡线。必须过正文复核。
        if !body_plus.is_empty() {
            reasons.push("位置:标题仅含主题词，正文复核".into());
            reasons.extend(body_plus.iter().map(|w| format!("正文复核加分词:{}", w)));
            HitLevel::BodyVerified
        } else {
            reasons.push("位置:标题仅含主题词且全文无农业语义".into());
            HitLevel::BodyWeak
        }
    } else if crate::intel::THEME_WORDS.iter().any(|w| full.contains(w)) && !body_plus.is_empty() {
        // 标题完全没有主题词，主题词只出现在正文——**需求②要救回的那批**（只查标题会整条漏掉）
        reasons.push("位置:标题未含主题词，仅正文命中".into());
        reasons.extend(body_plus.iter().map(|w| format!("正文复核加分词:{}", w)));
        HitLevel::BodyVerified
    } else if crate::intel::THEME_WORDS.iter().any(|w| full.contains(w)) {
        reasons.push("位置:仅正文含主题词且无农业语义".into());
        HitLevel::BodyWeak
    } else {
        HitLevel::None
    };

    TwoStageHit { level, reasons, relevance }
}

/// 把两级命中结果写回条目：升级相关性的同时**保留判定依据**。
///
/// 为什么要单独一个函数：抓取适配器（Epoint / 池州 / 芜湖 / 官网）都要做同一件事，
/// 各自写一遍必然漂移；且 `manual_verdict` 必须不受自动判定影响（AC-2-7）。
pub fn apply_two_stage(item: &mut IntelItem, body: &str) {
    if item.manual_verdict {
        return;
    }
    let hit = two_stage(&item.title, body);
    item.relevance = match hit.level {
        HitLevel::Title => hit.relevance,
        // 正文复核通过 → 视为 Core（这是需求②要救回的那批）
        HitLevel::BodyVerified => Relevance::Core,
        // 弱命中 → Suspect，人工可改判
        HitLevel::BodyWeak => Relevance::Suspect,
        HitLevel::None => Relevance::Excluded,
    };
    let mut r = hit.reasons;
    r.insert(0, format!("命中级别:{}", hit.level.label()));
    item.reasons = r;
}

// ─────────────────────────────────────────────────────────────────────────
// HTML 工具（企业官网 / 聚合站共用）
// ─────────────────────────────────────────────────────────────────────────
/// HTML → 纯文本。去脚本、样式、标签，解常见实体，折叠空白。
///
/// 与 `intel::clean_text` 的区别：那个是给**已是纯文本的字段**洗高亮标签用的（轻量）；
/// 这个是给**整页 HTML**用的，必须先剥 `<script>` / `<style>` 的整块内容，
/// 否则 JS 里的字符串会混进正文、污染关键词计数与 5-gram 指纹。
pub fn html_to_text(html: &str) -> String {
    let mut s = String::with_capacity(html.len());
    let lower = html.to_ascii_lowercase();
    let mut i = 0usize;
    while i < html.len() {
        // 整块跳过 script / style
        let mut skipped = false;
        for tag in ["<script", "<style"] {
            if lower[i..].starts_with(tag) {
                let close = if tag == "<script" { "</script>" } else { "</style>" };
                match lower[i..].find(close) {
                    Some(p) => {
                        i += p + close.len();
                        skipped = true;
                    }
                    None => {
                        i = html.len();
                        skipped = true;
                    }
                }
                break;
            }
        }
        if skipped {
            continue;
        }
        // 普通标签：整段跳过但保留标签之间的文字
        if lower[i..].starts_with('<') {
            match html[i..].find('>') {
                Some(p) => {
                    i += p + 1;
                    // 块级标签处补空格，避免「上一段」与「下一段」粘成一个词
                    s.push(' ');
                    continue;
                }
                None => break,
            }
        }
        let ch = html[i..].chars().next().unwrap();
        s.push(ch);
        i += ch.len_utf8();
    }
    let s = s
        .replace("&nbsp;", " ")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&");
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 从 HTML 里按属性名取 meta 值（`<meta name="ArticleTitle" content="…">`）。
pub fn meta_content(html: &str, name: &str) -> Option<String> {
    let needle = format!("name=\"{}\"", name);
    let pos = html.find(&needle)?;
    // meta 标签可能跨行，取到本标签结束为止
    let seg = &html[pos..];
    let end = seg.find('>').unwrap_or(seg.len());
    let tag = &seg[..end];
    let cp = tag.find("content=\"")?;
    let rest = &tag[cp + 9..];
    let qe = rest.find('"')?;
    Some(rest[..qe].trim().to_string())
}

/// 列表页里的一条（标题 + 详情链接 + 日期）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListEntry {
    pub title: String,
    pub url: String,
    pub date: String,
}

/// 从企业官网 / 聚合站列表页解析条目。
///
/// 手法刻意保守：只认 `<a href="/content/detail/...">标题</a>` 这类**同站相对链接**，
/// 并用「链接前最近的日期串」补日期（普农列表格式为 `<li><span>2026-11-04</span><a …>标题</a></li>`）。
/// 不做通用 HTML 解析库依赖：这两类站结构稳定，正则/游标足够，且避免为一个功能引入 html5ever 全栈。
pub fn parse_list_entries(html: &str, detail_prefix: &str) -> Vec<ListEntry> {
    parse_list_entries_in(html, detail_prefix, &[])
}

/// 带栏目白名单的列表解析。`cats` 非空时只保留路径里含 `detail_prefix/<cat>/` 的条目，
/// 用于阜阳/淮南这类「首页各分区混排」的门户（详见 [`HtmlSourceCfg::cat_prefixes`]）。
pub fn parse_list_entries_in(html: &str, detail_prefix: &str, cats: &[&str]) -> Vec<ListEntry> {
    let mut out = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut pos = 0usize;
    while let Some(i) = html[pos..].find(detail_prefix) {
        let start = pos + i;
        let seg = &html[start..];
        // href 值到引号结束
        let href_end = seg.find('"').unwrap_or(seg.len());
        let href = &seg[..href_end];
        let after = &seg[href_end..];
        pos = start + href_end;
        // 同一条公告可能同时出现在首页的多个栏目块里，按详情地址去重，避免库存虚高
        if seen.iter().any(|s| s == href) {
            continue;
        }
        // 栏目白名单：详情链接必须以 `detail_prefix + 栏目号 + /` 开头
        if !cats.is_empty() {
            let rest = &href[detail_prefix.len()..];
            let matched = cats.iter().any(|c| rest.starts_with(*c) && rest[c.len()..].starts_with('/'));
            if !matched {
                continue;
            }
        }
        // 标题在 > … </a>
        let title = match (after.find('>'), after.find("</a>")) {
            (Some(gt), Some(lt)) if lt > gt => clean_text(&after[gt + 1..lt]),
            _ => String::new(),
        };
        // 日期：链接前 200 字符内最后一个 YYYY-MM-DD
        // 注意 byte 200 可能在多字节 UTF-8 字符中间——必须回退到最近的 char boundary，
        // 否则真实页面（中文密度高）直接 panic（2026-11-06 普农实测踩中）。
        let mut pre_from = start.saturating_sub(200);
        while pre_from < start && !html.is_char_boundary(pre_from) {
            pre_from += 1;
        }
        let pre = &html[pre_from..start];
        // 地市门户的日期在**链接路径里**（`/20261225/<uuid>.html`），列表页不给 `<span>` 日期，
        // 故以「链接前的日期」优先、回落「链接里的日期」。
        let date = last_date_in(pre)
            .or_else(|| date_from_url(href))
            .unwrap_or_default();
        let title = strip_trailing_date(&title);
        if !title.is_empty() {
            seen.push(href.to_string());
            out.push(ListEntry {
                title,
                url: href.to_string(),
                date,
            });
        }
    }
    out
}

/// 从详情地址里取日期：`/jyxx/006002/006002003/20261225/<uuid>.html` → `2026-12-25`。
///
/// 只在**整段恰好 8 位数字且年份在 2000..=2100** 时返回，避免把栏目号（6/9/12 位）误判成日期。
pub fn date_from_url(href: &str) -> Option<String> {
    let b = href.as_bytes();
    let mut i = 0usize;
    while i + 9 < b.len() {
        if b[i] == b'/' && b[i + 9] == b'/' {
            let seg = &b[i + 1..i + 9];
            if seg.iter().all(|c| c.is_ascii_digit()) {
                let y: i32 = std::str::from_utf8(&seg[0..4]).ok()?.parse().ok()?;
                if (2000..=2100).contains(&y) {
                    let m = std::str::from_utf8(&seg[4..6]).ok()?;
                    let d = std::str::from_utf8(&seg[6..8]).ok()?;
                    let mi: u32 = m.parse().ok()?;
                    let di: u32 = d.parse().ok()?;
                    if (1..=12).contains(&mi) && (1..=31).contains(&di) {
                        return Some(format!("{}-{}-{}", &href[i + 1..i + 5], m, d));
                    }
                }
            }
        }
        i += 1;
    }
    None
}

/// 去掉标题尾部的日期串（阜阳首页标题形如「…项目招标计划 2026-12-25」）。
///
/// 中文标题按字节取尾 10 个可能落在多字节字符中间，必须先判 `is_char_boundary`
/// 再切片，否则直接 panic（本轮实测踩中）。
fn strip_trailing_date(title: &str) -> String {
    let t = title.trim_end();
    if t.len() < 10 {
        return title.to_string();
    }
    let start = t.len() - 10;
    if !t.is_char_boundary(start) {
        return title.to_string();
    }
    let cand = &t[start..];
    let b = cand.as_bytes();
    let shape_ok = b[4] == b'-'
        && b[7] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit());
    if shape_ok && date_from_url(&format!("/{}/", cand.replace('-', ""))).is_some() {
        return t[..start].trim_end().to_string();
    }
    title.to_string()
}

/// 取文本里**最后一个** `YYYY-MM-DD`（列表页日期在链接之前，用最后一个避免抓到页头日期）。
pub fn last_date_in(s: &str) -> Option<String> {
    let b: Vec<char> = s.chars().collect();
    let mut found: Option<String> = None;
    let mut i = 0usize;
    while i + 9 < b.len() {
        if b[i].is_ascii_digit() && b[i + 1].is_ascii_digit() && b[i + 2].is_ascii_digit() && b[i + 3].is_ascii_digit()
            && b[i + 4] == '-'
            && b[i + 5].is_ascii_digit()
            && b[i + 6].is_ascii_digit()
            && b[i + 7] == '-'
            && b[i + 8].is_ascii_digit()
            && b[i + 9].is_ascii_digit()
        {
            let cand: String = b[i..i + 10].iter().collect();
            let y: i32 = cand[..4].parse().unwrap_or(0);
            if (2000..=2100).contains(&y) {
                found = Some(cand);
            }
            i += 10;
            continue;
        }
        i += 1;
    }
    found
}

// ─────────────────────────────────────────────────────────────────────────
// 池州适配器（自有 JSON 接口）
// ─────────────────────────────────────────────────────────────────────────
/// 池州检索请求体。**参数名由站点 `partcommon.js` 的 `initPage()` 逆向得出**：
/// `{filter:{}, page, rows, searchKey, sourceType, categoryType}`。
/// 传给它的字段名写错会返回 `{"code":"9999","data":"系统异常"}`——本轮踩过。
pub fn build_chizhou_request(wd: &str, page: usize, rows: usize) -> String {
    serde_json::json!({
        "filter": {},
        "page": page + 1,           // 站点分页从 1 起
        "rows": rows,
        "searchKey": wd,
        "sourceType": "",
        "categoryType": "",
    })
    .to_string()
}

/// 池州响应 → IntelItem。**该接口不收回日期区间**，须本地按 `publishTime` 过滤（预研 5.3 已记）。
pub fn parse_chizhou(spec: &SiteSpec, resp: &str, today: &str, start: &str, end: &str) -> Result<Vec<IntelItem>, FetchFail> {
    let v: serde_json::Value = serde_json::from_str(resp).map_err(|_| FetchFail {
        body_head: head_chars(resp, DIAG_BODY_CHARS),
        ..FetchFail::local(FetchStatus::ParseError, "池州响应非 JSON")
    })?;
    // 站点自有的异常响应：code=9999 时没有 rows，必须显式报出来而不是当成「0 条」
    if let Some(code) = v.get("code").and_then(|c| c.as_str()) {
        if code == "9999" {
            return Err(FetchFail {
                body_head: head_chars(resp, DIAG_BODY_CHARS),
                ..FetchFail::local(FetchStatus::ParseError, "池州返回系统异常 code=9999")
            });
        }
    }
    // **不许静默回落**：`rows` 键缺失说明响应结构变了（或被打到别的端点），
    // 此时返回「0 条」会让界面显示"查询成功但今日无新增"，这是最危险的假绿。
    let rows = match v.get("rows").and_then(|r| r.as_array()) {
        Some(a) => a.clone(),
        None => {
            return Err(FetchFail {
                body_head: head_chars(resp, DIAG_BODY_CHARS),
                ..FetchFail::local(FetchStatus::ParseError, "池州响应缺 rows 键（结构变更或端点错）")
            })
        }
    };
    let mut items = Vec::new();
    for r in &rows {
        let title = clean_text(r.get("title").and_then(|t| t.as_str()).unwrap_or(""));
        if title.is_empty() {
            continue;
        }
        let body = clean_text(r.get("content").and_then(|t| t.as_str()).unwrap_or(""));
        let date = r
            .get("publishTime")
            .and_then(|t| t.as_str())
            .map(|s| s.chars().take(10).collect::<String>())
            .unwrap_or_default();
        // 本地日期窗口过滤（接口不认日期参数）
        if !date.is_empty() && (!start.is_empty() && date.as_str() < start) {
            continue;
        }
        if !date.is_empty() && (!end.is_empty() && date.as_str() > end) {
            continue;
        }
        let rel_url = r.get("url").and_then(|t| t.as_str()).unwrap_or("").trim().to_string();
        let url = if rel_url.starts_with("http") {
            rel_url.clone()
        } else if rel_url.starts_with('/') {
            format!("{}{}", spec.base, rel_url)
        } else {
            format!("{}/{}", spec.base, rel_url)
        };
        let (relevance, reasons) = classify(&title, &body);
        let area = r.get("regionCode").and_then(|t| t.as_str()).unwrap_or("").to_string();
        let mut item = IntelItem {
            key: format!("{}|{}", spec.id, url.trim()),
            site_id: spec.id.to_string(),
            site_name: spec.name.to_string(),
            title,
            org: String::new(),
            area,
            date,
            amount: None,
            url,
            relevance,
            reasons,
            incomplete: true, // 单位字段缺 → 如实标 incomplete（AC-2-1）
            manual_verdict: false,
            first_seen: today.to_string(),
            body_head: crate::intel::head_chars(&body, 600),
            // 该适配器读的是列表 JSON，接口不返回项目编号字段，交正文抽取兜底
            native_code: None,
        };
        apply_two_stage(&mut item, &body);
        items.push(item);
    }
    Ok(items)
}

// ─────────────────────────────────────────────────────────────────────────
// 芜湖适配器（独立 .NET API）
// ─────────────────────────────────────────────────────────────────────────
/// 芜湖 GET 请求 URL。该站只有**标题式检索**（`GetNoticePage`），没有全文检索参数——
/// 这是它与 Epoint 同族的本质差别，不是「参数没调对」。
pub fn build_wuhu_url(base: &str, wd: &str, page: usize, page_size: usize) -> String {
    format!(
        "{}/api/Home/GetNoticePage?pageIndex={}&pageSize={}&keyword={}",
        base,
        page + 1,
        page_size,
        urlencode(wd)
    )
}

/// 芜湖响应 → IntelItem。字段名按 .NET 侧 PascalCase 兼容两种写法。
pub fn parse_wuhu(spec: &SiteSpec, resp: &str, today: &str) -> Result<Vec<IntelItem>, FetchFail> {
    let v: serde_json::Value = serde_json::from_str(resp).map_err(|_| FetchFail {
        body_head: head_chars(resp, DIAG_BODY_CHARS),
        ..FetchFail::local(FetchStatus::ParseError, "芜湖响应非 JSON")
    })?;
    // 常见包装：{data:{list:[…]}} / {Data:[…]} / 直接数组
    let arr = v
        .pointer("/data/list")
        .or_else(|| v.pointer("/data/rows"))
        .or_else(|| v.get("Data"))
        .or_else(|| v.get("data"))
        .and_then(|x| x.as_array())
        .cloned()
        .or_else(|| v.as_array().cloned())
        .unwrap_or_default();
    if arr.is_empty() && !(v.is_array() || v.get("data").is_some() || v.get("Data").is_some()) {
        return Err(FetchFail {
            body_head: head_chars(resp, DIAG_BODY_CHARS),
            ..FetchFail::local(FetchStatus::ParseError, "芜湖响应未见 data/Data 包装键（结构变更或端点错）")
        });
    }
    let mut items = Vec::new();
    for r in &arr {
        let title = pick_str(r, &["Title", "title"]).map(|s| clean_text(&s)).unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        let date = pick_str(r, &["PublishDate", "publishDate", "CreateTime", "createTime"])
            .map(|s| s.chars().take(10).collect::<String>())
            .unwrap_or_default();
        let rel = pick_str(r, &["Url", "url", "LinkUrl", "linkurl"]).unwrap_or_default();
        let url = if rel.starts_with("http") {
            rel.clone()
        } else if rel.starts_with('/') {
            format!("{}{}", spec.base, rel)
        } else {
            format!("{}/{}", spec.base, rel)
        };
        let (relevance, reasons) = classify(&title, "");
        let mut item = IntelItem {
            key: format!("{}|{}", spec.id, url.trim()),
            site_id: spec.id.to_string(),
            site_name: spec.name.to_string(),
            title,
            org: String::new(),
            area: String::new(),
            date,
            amount: None,
            url,
            relevance,
            reasons,
            incomplete: true,
            manual_verdict: false,
            first_seen: today.to_string(),
            body_head: String::new(),
            native_code: None, // 该接口无项目编号字段
        };
        apply_two_stage(&mut item, ""); // 该接口无正文，只能标题命中
        items.push(item);
    }
    Ok(items)
}

fn pick_str(v: &serde_json::Value, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(s) = v.get(*k).and_then(|x| x.as_str()) {
            if !s.trim().is_empty() {
                return Some(s.trim().to_string());
            }
        }
    }
    None
}

fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

// ─────────────────────────────────────────────────────────────────────────
// 企业官网 / 聚合站适配器（列表 → 逐条详情）
// ─────────────────────────────────────────────────────────────────────────
/// 企业官网 / 聚合站抓取配置（不塞进 `SiteSpec`，避免动既有 20 项注册表字面量）。
#[derive(Debug, Clone, Copy)]
pub struct HtmlSourceCfg {
    pub site_id: &'static str,
    pub site_name: &'static str,
    pub base: &'static str,
    /// 公告频道列表页路径（普农：`/content/channel/6038695d2792eea9207b23c7/`；
    /// 地市门户用首页：阜阳 `/fuyang/`、淮南 `/`）
    pub list_path: &'static str,
    /// 详情链接前缀（用于列表页定位条目）
    pub detail_prefix: &'static str,
    /// 条目归属地区（界面「地区」列取这个值；旧版写死「铜陵」只适用普农）
    pub area: &'static str,
    /// 栏目号白名单（按详情链接里的路径片段匹配，空表示不过滤）
    ///
    /// 阜阳/淮南首页把各交易分区的公告混排在一起，只有白名单内的栏目才是招标/采购公告，
    /// 不过滤会把产权拍卖、土地出让、中标结果一并拉进来，白耗详情页请求。
    pub cat_prefixes: &'static [&'static str],
    /// 是否必须进详情页取正文（企业官网/聚合站均为 true）
    pub fetch_detail: bool,
}

/// 普农集团（安徽省普济圩现代农业集团）通知公告频道——需求③的首个实锚源。
pub const PJWNC: HtmlSourceCfg = HtmlSourceCfg {
    site_id: "pjwnc",
    site_name: "安徽省普济圩现代农业集团（普农集团）",
    base: "http://www.pjwnc.com",
    list_path: "/content/channel/6038695d2792eea9207b23c7/",
    detail_prefix: "/content/detail/",
    area: "铜陵", // 普农位于铜陵市普济圩；源配置固定地区
    cat_prefixes: &[],
    fetch_detail: true,
};

/// 阜阳市公共资源交易平台（2025-09-22 改版后的新域名）。
///
/// 实测 2026-12-26：栏目页 `/fuyang/jyxx/006002/transinfogc.html` 只回模板壳，
/// 列表由 `/fuyang/rest/GgSearchAction/getInfoMationList` 异步取数；首页 `/fuyang/`
/// 的栏目块是静态 HTML，明细地址形如 `/fuyang/jyxx/006002/006002003/20261225/<uuid>.html`。
/// 白名单依据首页真实标题统计：006002/006002003 14/14 条含「招标公告」、
/// 006001/006001002 4/7 条含「招标公告」（政府采购公开招标）、006006/006006001 3/11 条。
pub const FUYANG_CITY: HtmlSourceCfg = HtmlSourceCfg {
    site_id: "fuyang",
    site_name: "阜阳市公共资源交易平台",
    base: "https://jyzx.fy.gov.cn",
    list_path: "/fuyang/",
    detail_prefix: "/fuyang/jyxx/",
    area: "阜阳",
    cat_prefixes: &["006002/006002003", "006001/006001002", "006006/006006001"],
    fetch_detail: true,
};

/// 淮南市公共资源交易平台（2025-04-30 改版后的新域名）。
///
/// 实测 2026-12-26：子栏目页 `/jyxx/012001/012001001/trade_info.html` 回 200 但条目不进 HTML，
/// 列表接口 `/rest/secaction/getJyxxInfoListYzm` 必须带 YZM/ImgGuid（验证码）；
/// `/datajson/category<号>.json` 只给栏目结构、不含条目。首页 `/` 的栏目块是静态 HTML，
/// 明细地址形如 `/jyxx/012002/012002001/012002001001/20261223/<uuid>.html`，详情页 200 可抓
/// （实测一条「淮南市西部片区排水防涝…竞争性磋商公告」标题取回正常）。
/// 白名单依据栏目页服务端渲染的栏目名（012001001=招标公告、012002001=招标公告）
/// 与首页标题统计（012006004 9/77、012007001 7/90 条含「招标/采购公告」）。
pub const HUAINAN_CITY: HtmlSourceCfg = HtmlSourceCfg {
    site_id: "huainan",
    site_name: "淮南市公共资源交易平台",
    base: "https://jy.ggj.huainan.gov.cn",
    list_path: "/",
    detail_prefix: "/jyxx/",
    area: "淮南",
    cat_prefixes: &[
        "012001/012001001", // 工程建设·招标公告
        "012002/012002001", // 政府采购·招标公告
        "012006/012006004", // 其它交易·交易公告
        "012007/012007001", // 小额工程·交易公告
    ],
    fetch_detail: true,
};

/// 皖北七市农业农村局「通知公告 / 公示公告」栏目（v3.5.27，用户 2026-12-26 需求）。
///
/// 实地实测（2026-12-26，`nong/listurls.txt` 逐条 200 + 列表页真实条目）：
/// 栏目页均为服务端渲染 HTML，详情链接形态见各自 `detail_prefix`；
/// 详情页 200 可取正文（html_to_text 后做两级命中）。
/// 七市口径与看板 CRM 一致：淮北 / 亳州 / 宿州 / 蚌埠 / 阜阳 / 淮南 / 滁州。
pub const GOV_HUAIBEI: HtmlSourceCfg = HtmlSourceCfg {
    site_id: "gov_huaibei",
    site_name: "淮北市农业农村局·通知公告",
    base: "https://ny.huaibei.gov.cn",
    list_path: "/xxfb/tzgg/index.html",
    detail_prefix: "/xxfb/tzgg/",
    area: "淮北",
    cat_prefixes: &[],
    fetch_detail: true,
};

pub const GOV_BOZHOU: HtmlSourceCfg = HtmlSourceCfg {
    site_id: "gov_bozhou",
    site_name: "亳州市农业农村局·通知公告",
    base: "https://nyncj.bozhou.gov.cn",
    list_path: "/Content/showList/3867/page_1.html",
    detail_prefix: "/Content/show/",
    area: "亳州",
    cat_prefixes: &[],
    fetch_detail: true,
};

/// **v3.6.1 改址（拼音撞名）**：旧 base `https://nyncj.suzhou.gov.cn` 实测是**江苏苏州市农业农村局**
/// （标题「公示公告 - 苏州市农业农村局」，25 处「苏州」、0 处「宿州」）。安徽宿州为
/// `https://nyncj.ahsz.gov.cn`（标题「通知公告_宿州市农业农村局」，29 处「宿州」、0 处「苏州」）。
pub const GOV_SUZHOU: HtmlSourceCfg = HtmlSourceCfg {
    site_id: "gov_suzhou",
    site_name: "宿州市农业农村局·通知公告",
    base: "https://nyncj.ahsz.gov.cn",
    list_path: "/tzgg/index.html",
    detail_prefix: "/tzgg/",
    area: "宿州",
    cat_prefixes: &[],
    fetch_detail: true,
};

pub const GOV_BENGBU: HtmlSourceCfg = HtmlSourceCfg {
    site_id: "gov_bengbu",
    site_name: "蚌埠市农业农村局·通知公告",
    base: "https://nyncj.bengbu.gov.cn",
    list_path: "/xwdt/tzgg/index.html",
    detail_prefix: "/xwdt/tzgg/",
    area: "蚌埠",
    cat_prefixes: &[],
    fetch_detail: true,
};

pub const GOV_FUYANG: HtmlSourceCfg = HtmlSourceCfg {
    site_id: "gov_fuyang",
    site_name: "阜阳市农业农村局·通知公告",
    base: "https://nync.fy.gov.cn",
    list_path: "/Content/showList/4759/page_1.html",
    detail_prefix: "/Content/show/",
    area: "阜阳",
    cat_prefixes: &[],
    fetch_detail: true,
};

pub const GOV_HUAINAN: HtmlSourceCfg = HtmlSourceCfg {
    site_id: "gov_huainan",
    site_name: "淮南市农业农村局·通知公告",
    base: "https://nyncj.huainan.gov.cn",
    list_path: "/xwzx/tzgg/index.html",
    detail_prefix: "/xwzx/tzgg/",
    area: "淮南",
    cat_prefixes: &[],
    fetch_detail: true,
};

pub const GOV_CHUZHOU: HtmlSourceCfg = HtmlSourceCfg {
    site_id: "gov_chuzhou",
    site_name: "滁州市农业农村局·通知公告",
    base: "https://nyncj.chuzhou.gov.cn",
    list_path: "/xwdt/tzgg/index.html",
    detail_prefix: "/xwdt/tzgg/",
    area: "滁州",
    cat_prefixes: &[],
    fetch_detail: true,
};

/// `gov_*` 站点 id → 抓取配置。未登记的 id 返回 None（调用方按 ParseError 如实上报）。
pub fn gov_cfg(site_id: &str) -> Option<&'static HtmlSourceCfg> {
    match site_id {
        "gov_huaibei" => Some(&GOV_HUAIBEI),
        "gov_bozhou" => Some(&GOV_BOZHOU),
        "gov_suzhou" => Some(&GOV_SUZHOU),
        "gov_bengbu" => Some(&GOV_BENGBU),
        "gov_fuyang" => Some(&GOV_FUYANG),
        "gov_huainan" => Some(&GOV_HUAINAN),
        "gov_chuzhou" => Some(&GOV_CHUZHOU),
        _ => None,
    }
}

/// 地市门户首页栏目块配置（阜阳 / 淮南 2025 改版站）。查表而非 match 里堆 if，
/// 目的是让新增门户站只改表、不动分派逻辑。
pub fn city_home_cfg(site_id: &str) -> Option<&'static HtmlSourceCfg> {
    match site_id {
        "fuyang" => Some(&FUYANG_CITY),
        "huainan" => Some(&HUAINAN_CITY),
        _ => None,
    }
}

/// 每日详情正文复核上限（每个源）。
///
/// 详细理由：检索接口回的 `content` 是摘要片段（实测 503 字节起），
/// **正文里才有的主题词 / 排除词**在片段上看不到，会漏采或误采。
/// 复核按「可疑优先、片段短优先」排序取前 N 条，兼顾判定质量与对目标站的压力。
pub const DETAIL_VERIFY_CAP: usize = 12;

/// 对既有接口源的条目补抓详情页正文，用全文重跑分类与两级命中。
///
/// 只处理「有详情地址且未判排除」的条目；按（可疑优先，正文片段短优先）排序，
/// 最多取 `cap` 条——这是**成本可控**的落点：片段已经够长且判定为相关的条目不动。
/// 单条详情失败不改写该条判据，只把它标成 incomplete（与列表解析失败同口径）。
pub fn verify_bodies(items: &mut [IntelItem], http: &dyn Http, cap: usize) -> usize {
    let mut cand: Vec<usize> = items
        .iter()
        .enumerate()
        .filter(|(_, it)| !it.url.trim().is_empty() && it.relevance != crate::intel::Relevance::Excluded)
        .map(|(i, _)| i)
        .collect();
    cand.sort_by_key(|&i| {
        let it = &items[i];
        let suspect_first = if it.relevance == crate::intel::Relevance::Suspect { 0 } else { 1 };
        (suspect_first, it.body_head.chars().count())
    });
    let mut done = 0usize;
    for i in cand.into_iter().take(cap) {
        let url = items[i].url.clone();
        match http.get(&url, Duration::from_secs(FETCH_TIMEOUT_SECS)) {
            Ok(h) => {
                let body = html_to_text(&h);
                if body.trim().is_empty() {
                    continue;
                }
                let (relevance, reasons) = classify(&items[i].title, &body);
                items[i].relevance = relevance;
                items[i].reasons = reasons;
                items[i].body_head = crate::intel::head_chars(&body, 600);
                // `incomplete` 的语义是「六项必填字段缺任一」，与正文取没取到是两件事，这里不得改写
                apply_two_stage(&mut items[i], &body);
                done += 1;
            }
            Err(_) => {
                // 详情取不到只影响该条的判定依据，不改写必填字段缺失标记
            }
        }
    }
    done
}


/// 抓列表页 → 解析条目 → 逐条进详情取正文 → 两级命中。
///
/// 详情页逐条请求是必要成本：列表页只有标题，而需求②的点就是「标题没有主题词、正文才有」，
/// 不取正文就无法复核。为控制对目标站的压力，条目数上限与调用方传入的 `max_items` 一致，
/// 且调用方负责站内 ≥2s 间隔（本模块不 sleep，便于测试）。
pub fn fetch_html_source(
    cfg: &HtmlSourceCfg,
    http: &dyn Http,
    _wd: &str,
    _start: &str,
    _end: &str,
    today: &str,
    max_items: usize,
) -> Result<Vec<IntelItem>, FetchFail> {
    let list_url = format!("{}{}", cfg.base, cfg.list_path);
    let list_html = http
        .get(&list_url, Duration::from_secs(FETCH_TIMEOUT_SECS))
        .map_err(|e| FetchFail::from_http(&e, &list_url, 1))?;
    ensure_not_blocked(&list_html, &list_url)?;
    let entries = parse_list_entries_in(&list_html, cfg.detail_prefix, cfg.cat_prefixes);
    if entries.is_empty() {
        return Err(FetchFail {
            body_head: head_chars(&list_html, DIAG_BODY_CHARS),
            ..FetchFail::local(FetchStatus::ParseError, "列表页未解析到详情链接")
        });
    }
    let mut items = Vec::new();
    for e in entries.into_iter().take(max_items) {
        let url = format!("{}{}", cfg.base, e.url);
        let body = if cfg.fetch_detail {
            match http.get(&url, Duration::from_secs(FETCH_TIMEOUT_SECS)) {
                Ok(h) => html_to_text(&h),
                // 单条详情失败不该拖垮整源：把该条记为 incomplete，正文留空
                Err(_) => String::new(),
            }
        } else {
            String::new()
        };
        let title = if e.title.is_empty() {
            // 列表标题缺失时用详情页 ArticleTitle（普农详情页有此 meta）
            String::new()
        } else {
            e.title.clone()
        };
        let (relevance, reasons) = classify(&title, &body);
        let mut item = IntelItem {
            key: format!("{}|{}", cfg.site_id, url.trim()),
            site_id: cfg.site_id.to_string(),
            site_name: cfg.site_name.to_string(),
            title,
            org: cfg.site_name.to_string(),
            area: cfg.area.to_string(),
            date: e.date.clone(),
            amount: None,
            url,
            relevance,
            reasons,
            incomplete: body.is_empty(),
            manual_verdict: false,
            first_seen: today.to_string(),
            body_head: crate::intel::head_chars(&body, 600),
            native_code: None, // 普农独立 API 不返回编号字段
        };
        apply_two_stage(&mut item, &body);
        items.push(item);
    }
    Ok(items)
}

// ─────────────────────────────────────────────────────────────────────────
// 统一分派（intel.rs 的 fetch_site 调这里，避免两处各自 match）
// ─────────────────────────────────────────────────────────────────────────
/// 按源类型抓取。`Http` 由调用方提供（生产 `UreqFetcher`，测试 mock）。
pub fn fetch_by_kind(
    spec: &SiteSpec,
    http: &dyn Http,
    wd: &str,
    start: &str,
    end: &str,
    today: &str,
) -> Result<Vec<IntelItem>, FetchFail> {
    match kind_of(spec.id) {
        SourceKind::ChizhouJson => {
            let url = format!("{}/front/search/list", spec.base);
            let body = build_chizhou_request(wd, 0, 15);
            let resp = http
                .post_json(&url, &body, Duration::from_secs(FETCH_TIMEOUT_SECS))
                .map_err(|e| FetchFail::from_http(&e, &url, 1))?;
            ensure_not_blocked(&resp, &url)?;
            parse_chizhou(spec, &resp, today, start, end)
        }
        SourceKind::WuhuDotNet => {
            let url = build_wuhu_url(spec.base, wd, 0, 15);
            let resp = http
                .get(&url, Duration::from_secs(FETCH_TIMEOUT_SECS))
                .map_err(|e| FetchFail::from_http(&e, &url, 1))?;
            ensure_not_blocked(&resp, &url)?;
            parse_wuhu(spec, &resp, today)
        }
        SourceKind::EnterpriseCms | SourceKind::AggregatorHtml | SourceKind::CityHome | SourceKind::GovAgri => {
            // HTML 源在 site 注册表里没有条目时，用内置配置兜底
            let cfg = match kind_of(spec.id) {
                SourceKind::EnterpriseCms => PJWNC,
                SourceKind::CityHome => *city_home_cfg(spec.id).ok_or_else(|| {
                    FetchFail::local(
                        FetchStatus::ParseError,
                        "未知地市门户源（无首页栏目抓取配置）",
                    )
                })?,
                SourceKind::GovAgri => *gov_cfg(spec.id).ok_or_else(|| {
                    FetchFail::local(
                        FetchStatus::ParseError,
                        "未登记的农业农村局公示源（无栏目抓取配置）",
                    )
                })?,
                _ => HtmlSourceCfg {
                    site_id: "yibao",
                    site_name: spec.name,
                    base: spec.base,
                    list_path: "/",
                    detail_prefix: "/detail/",
                    area: "",
                    cat_prefixes: &[],
                    fetch_detail: true,
                },
            };
            fetch_html_source(&cfg, http, wd, start, end, today, 20)
        }
        SourceKind::EpointFulltext => Err(FetchFail::local(
            FetchStatus::ParseError,
            "Epoint 源由 intel::fetch_epoint 处理（本分派不接管）",
        )),
    }
}

/// 黄山站实况：`/inteligentsearch` 前缀存在但要求 `authorization` 头，缺头即 403。
/// 预研表 6 处失效域名修正之一。**不得把它标成「已接入」**——这里给结构化结论供注册表 note 使用。
pub fn huangshan_status() -> (&'static str, &'static str) {
    (
        "NeedsCredential",
        "实测 403：{\"error\":\"Missing authorization header,缺失授权令牌\"}；旧前缀 /inteligentSearch 为 404（nginx）。未取得凭据前不计入已接入",
    )
}

// ─────────────────────────────────────────────────────────────────────────
// 测试
// ─────────────────────────────────────────────────────────────────────────
#[cfg(test)]
mod tests {
    use super::*;
    use crate::intel::HttpErr;
    use std::cell::RefCell;

    // ── 两级命中（需求②）──
    #[test]
    fn title_hit_is_direct() {
        let h = two_stage("XX市农业无人机采购项目招标公告", "");
        // 标题同时含主题词与农业加分词（"农业"）→ 无需进正文即可判 Title
        assert_eq!(h.level, HitLevel::Title);
        assert!(h.level.enters_pool());
    }

    /// 普农真实案例：标题只含「无人机」不含「农业无人机」，正文才有农业语义。
    #[test]
    fn pjwnc_case_is_body_verified_not_title() {
        let title = "普农集团综合农事服务中心无人机采购项目招标公告";
        let body = "一、项目基本情况 1.项目编号：TLTRZB【2026】074 2.项目名称：普农集团综合农事服务中心无人机采购项目 \
                    采购需求：植保无人机2台，用于田间病虫害防治、施肥、撒播作业";
        let h = two_stage(title, body);
        assert_eq!(h.level, HitLevel::BodyVerified, "标题含无人机但正文有农业加分词，应判正文复核命中");
        assert!(h.reasons.iter().any(|r| r.contains("正文复核加分词:植保")), "命中依据必须逐词给出");
        assert!(h.reasons.iter().any(|r| r.contains("正文复核")), "须写明复核位置: {:?}", h.reasons);
    }

    /// 反向：正文只有「无人机」但没有农业语义 → 弱命中，不能直接升级为 Core。
    #[test]
    fn body_theme_without_agri_plus_is_weak() {
        let h = two_stage("某园区安防设备采购", "配套无人机1台用于园区巡检");
        assert_eq!(h.level, HitLevel::BodyWeak);
        assert!(!h.level.enters_pool(), "仅弱命中不得直接进线索池");
    }

    /// 反向：两级都不命中。
    #[test]
    fn no_hit_returns_none() {
        let h = two_stage("办公家具采购", "桌椅板凳若干");
        assert_eq!(h.level, HitLevel::None);
        assert!(!h.level.enters_pool());
    }

    /// apply_two_stage 对人工改判不生效（AC-2-7）。
    #[test]
    fn manual_verdict_is_never_overridden() {
        let spec = SiteSpec {
            id: "t", name: "测试", city: "测试", tier: crate::intel::Tier::CityBatch1,
            base: "https://x", epoint: None, note: "",
        };
        let mut it = IntelItem {
            key: "k".into(), site_id: spec.id.into(), site_name: spec.name.into(),
            title: "无关".into(), org: "o".into(), area: "a".into(), date: "2026-11-01".into(),
            amount: None, url: "u".into(), relevance: Relevance::Core, reasons: vec![],
            incomplete: false, manual_verdict: true, first_seen: "2026-11-05".into(),
            body_head: String::new(),
            native_code: None,
        };
        apply_two_stage(&mut it, "办公室采购");
        assert_eq!(it.relevance, Relevance::Core, "人工改判过的条目不得被自动判定覆盖");
    }

    // ── HTML 工具 ──
    #[test]
    fn html_to_text_strips_script_and_tags() {
        let h = r#"<p class="a">普农集团</p><script>var x="无人机";</script><span>植保&nbsp;无人机</span>"#;
        let t = html_to_text(h);
        assert!(t.contains("普农集团"));
        assert!(!t.contains("var x"), "script 整块内容必须剔除，否则污染关键词计数: {}", t);
        assert!(t.contains("植保 无人机"), "实体解码与块间空格: {}", t);
    }

    #[test]
    fn meta_content_reads_article_title() {
        let h = r#"<meta name="ArticleTitle" content="普农集团综合农事服务中心无人机采购项目招标公告">"#;
        assert_eq!(
            meta_content(h, "ArticleTitle").as_deref(),
            Some("普农集团综合农事服务中心无人机采购项目招标公告")
        );
    }

    #[test]
    fn list_entries_pick_date_from_preceding_span() {
        // 与普农实测结构一致：<li><span>日期</span><a href="…" title="…">标题</a></li>
        let h = r#"<ul><li><span>2026-11-04</span><a href="/content/detail/6aeaee8b575e5df96d8b4583.html" title="x">普农集团综合农事服务中心插秧机采购补充公告   </a></li>
                   <li><span>2026-10-28</span><a href="/content/detail/6ae19b3c575e5d1a568b4571.html">普农集团综合农事服务中心无人机采购项目招标公告</a></li></ul>"#;
        let e = parse_list_entries(h, "/content/detail/");
        assert_eq!(e.len(), 2);
        assert_eq!(e[1].date, "2026-10-28");
        assert_eq!(e[1].title, "普农集团综合农事服务中心无人机采购项目招标公告");
        assert!(e[1].url.starts_with("/content/detail/6ae19b3c"));
    }

    #[test]
    fn last_date_in_takes_last_not_header() {
        let s = "页头 2022-05-25 … 条目 2026-11-04";
        assert_eq!(last_date_in(s).as_deref(), Some("2026-11-04"));
    }

    // ── 池州 ──
    #[test]
    fn chizhou_request_matches_site_js_shape() {
        let b = build_chizhou_request("无人机", 0, 15);
        let v: serde_json::Value = serde_json::from_str(&b).unwrap();
        assert_eq!(v["page"], 1, "站点分页从 1 起");
        assert_eq!(v["rows"], 15);
        assert_eq!(v["searchKey"], "无人机");
        assert!(v.get("filter").is_some(), "缺 filter 会返回 code=9999");
    }

    /// 池州异常响应必须显式报错，不能当成「0 条」（否则界面上「0 条」看起来是正常的）。
    #[test]
    fn chizhou_code_9999_is_error_not_empty() {
        let spec = SiteSpec {
            id: "chizhou", name: "池州", city: "池州", tier: crate::intel::Tier::CityBatch2,
            base: "https://ggj.chizhou.gov.cn", epoint: None, note: "",
        };
        let resp = r#"{"code":"9999","data":"系统异常，请稍后再试","msg":"系统异常"}"#;
        let r = parse_chizhou(&spec, resp, "2026-11-05", "2026-08-01", "2026-11-05");
        assert!(r.is_err());
        let f = r.unwrap_err();
        assert_eq!(f.status, FetchStatus::ParseError);
        assert!(f.detail.contains("9999"));
    }

    #[test]
    fn chizhou_rows_are_date_filtered_locally() {
        let spec = SiteSpec {
            id: "chizhou", name: "池州", city: "池州", tier: crate::intel::Tier::CityBatch2,
            base: "https://ggj.chizhou.gov.cn", epoint: None, note: "",
        };
        let resp = r#"{"rows":[{"title":"植保无人机采购","content":"田间病虫害防治","publishTime":"2026-10-20 09:00:00","url":"/front/detail/1","regionCode":"341700"},
                              {"title":"老项目","content":"","publishTime":"2026-06-01 09:00:00","url":"/front/detail/2","regionCode":"341700"}]}"#;
        let items = parse_chizhou(&spec, resp, "2026-11-05", "2026-08-01", "2026-11-05").unwrap();
        assert_eq!(items.len(), 1, "接口不认日期参数，越窗条目须本地剔除");
        assert!(items[0].url.starts_with("https://ggj.chizhou.gov.cn/front/detail/1"));
    }

    // ── 芜湖 ──
    #[test]
    fn wuhu_url_is_title_only_search() {
        let u = build_wuhu_url("https://ggzy.wuhu.gov.cn", "无人机", 0, 15);
        assert!(u.contains("GetNoticePage"));
        assert!(u.contains("pageIndex=1"));
        assert!(u.contains("keyword=%E6%97%A0%E4%BA%BA%E6%9C%BA"), "中文须百分号编码: {}", u);
    }

    #[test]
    fn wuhu_parse_handles_list_wrapper() {
        let spec = SiteSpec {
            id: "wuhu", name: "芜湖", city: "芜湖", tier: crate::intel::Tier::CityBatch2,
            base: "https://ggzy.wuhu.gov.cn", epoint: None, note: "",
        };
        let resp = r#"{"data":{"list":[{"Title":"无人机采购项目","PublishDate":"2026-10-30 10:00:00","Url":"/detail/1"}]}}"#;
        let items = parse_wuhu(&spec, resp, "2026-11-05").unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "无人机采购项目");
        assert_eq!(items[0].date, "2026-10-30");
        assert!(items[0].incomplete, "无单位/地区字段，须如实标 incomplete");
    }

    // ── 源类型 ──
    #[test]
    fn aggregator_is_never_primary() {
        assert!(!SourceKind::AggregatorHtml.is_primary());
        assert!(SourceKind::EnterpriseCms.is_primary(), "企业官网是首发方，归主源");
        assert!(SourceKind::EpointFulltext.is_primary());
    }

    #[test]
    fn html_sources_need_detail_fetch_but_apis_do_not() {
        assert!(SourceKind::EnterpriseCms.needs_detail_fetch());
        assert!(!SourceKind::EpointFulltext.needs_detail_fetch(),
            "Epoint/池州/芜湖的检索响应本身带 content，二次请求是浪费");
    }

    // ── 企业官网端到端（mock Http，验证「列表 → 详情 → 两级命中」链路）──
    struct MockHttp {
        list: String,
        detail: String,
        calls: RefCell<Vec<String>>,
    }
    impl Http for MockHttp {
        fn post_json(&self, url: &str, _b: &str, _t: Duration) -> Result<String, HttpErr> {
            self.calls.borrow_mut().push(url.to_string());
            Err(HttpErr::Status(404, String::new()))
        }
        fn get(&self, url: &str, _t: Duration) -> Result<String, HttpErr> {
            self.calls.borrow_mut().push(url.to_string());
            if url.ends_with("6038695d2792eea9207b23c7/") {
                Ok(self.list.clone())
            } else {
                Ok(self.detail.clone())
            }
        }
    }

    #[test]
    fn enterprise_cms_end_to_end_verifies_pjwnc_tender() {
        let list = r#"<ul><li><span>2026-10-28</span><a href="/content/detail/6ae19b3c575e5d1a568b4571.html">普农集团综合农事服务中心无人机采购项目招标公告</a></li></ul>"#;
        let detail = r#"<meta name="ArticleTitle" content="普农集团综合农事服务中心无人机采购项目招标公告">
                        <div class="content"><p>1.项目编号：TLTRZB【2026】074</p>
                        <p>采购植保无人机2台，用于田间病虫害防治、施肥、撒播作业</p></div>
                        <script>var x='航拍';</script>"#;
        let http = MockHttp { list: list.into(), detail: detail.into(), calls: RefCell::new(vec![]) };
        let items = fetch_html_source(&PJWNC, &http, "无人机", "", "", "2026-11-05", 20).unwrap();
        assert_eq!(items.len(), 1);
        let it = &items[0];
        assert_eq!(it.date, "2026-10-28");
        assert!(it.url.starts_with("http://www.pjwnc.com/content/detail/6ae19b3c"));
        assert_eq!(it.relevance, Relevance::Core, "正文复核通过应升级为相关: {:?}", it.reasons);
        assert!(it.reasons.iter().any(|r| r.contains("正文复核命中")), "依据: {:?}", it.reasons);
        // 详情页的 script 内容不得混入判定
        assert!(!it.reasons.iter().any(|r| r.contains("航拍")), "script 内文字不应参与判定: {:?}", it.reasons);
        // 列表一次 + 详情一次
        assert_eq!(http.calls.borrow().len(), 2);
        // 地区取自源配置，不再写死
        assert_eq!(it.area, "铜陵");
    }

    // ── 地市门户首页栏目块（阜阳 / 淮南，v3.5.26）──
    /// 日期只认「整段 8 位数字」的路径段，栏目号（6/9/12 位）不得被当成日期。
    #[test]
    fn date_from_url_reads_dated_segment_only() {
        assert_eq!(
            date_from_url("/fuyang/jyxx/006002/006002003/20261225/abc.html").as_deref(),
            Some("2026-12-25")
        );
        assert_eq!(
            date_from_url("/jyxx/012002/012002001/012002001001/20261223/x.html").as_deref(),
            Some("2026-12-23")
        );
        assert_eq!(date_from_url("/fuyang/jyxx/006002/006002003/transinfogc.html"), None);
    }

    /// 阜阳首页：白名单外的产权拍卖、栏目页入口都不该进采集，标题尾部日期要去掉。
    #[test]
    fn fuyang_home_respects_category_whitelist() {
        let home = r#"
          <ul class="news">
            <li><a href="/fuyang/jyxx/006002/006002003/20261225/63898cdf-ae7c-4c6a-a328-f515c9f6c958.html">临泉县城南应急加压泵站及配套管网供水工程监理招标公告 2026-12-25</a></li>
            <li><a href="/fuyang/jyxx/006003/006003001/20261225/aaaa0000-0000-0000-0000-000000000001.html">某厂房租赁权网络拍租公告 2026-12-25</a></li>
            <li><a href="/fuyang/jyxx/006002/transinfogc.html">工程建设</a></li>
          </ul>"#;
        let got = parse_list_entries_in(home, FUYANG_CITY.detail_prefix, FUYANG_CITY.cat_prefixes);
        assert_eq!(got.len(), 1, "只应收白名单栏目内的条目: {:?}", got);
        assert_eq!(got[0].date, "2026-12-25", "日期应取自链接里的 /YYYYMMDD/");
        assert!(got[0].title.ends_with("招标公告"), "标题尾部日期应去掉: {}", got[0].title);
        assert!(got[0].url.starts_with("/fuyang/jyxx/006002/006002003/"));
    }

    /// 淮南首页是三层栏目号（6/9/12 位），白名单按前两级匹配；同一条公告重复出现要按地址去重。
    #[test]
    fn huainan_home_matches_three_level_paths_and_dedupes() {
        let home = r#"
          <a href="/jyxx/012001/012001001/012001001001/20261215/bbbb0000-0000-0000-0000-000000000002.html">[正在招标]大通区城市北部片区排水防涝工程EPC总承包项目招标公告（第1次）</a>
          <a href="/jyxx/012003/012003001/20261225/cccc0000-0000-0000-0000-000000000003.html">原淮南市纺织厂淮纺医院主楼房产五年租赁权交易公告</a>
          <a href="/jyxx/012001/012001001/012001001001/20261215/bbbb0000-0000-0000-0000-000000000002.html">[正在招标]大通区城市北部片区排水防涝工程EPC总承包项目招标公告（第1次）</a>"#;
        let got = parse_list_entries_in(home, HUAINAN_CITY.detail_prefix, HUAINAN_CITY.cat_prefixes);
        assert_eq!(got.len(), 1, "白名单外栏目剔除 + 重复地址去重: {:?}", got);
        assert_eq!(got[0].date, "2026-12-15");
        assert!(
            got[0].title.starts_with("[正在招标]"),
            "站点标题前缀原样保留: {}",
            got[0].title
        );
    }

    /// 实网验证（不进常规回归）：`cargo test -p wb-core --offline live_city_home -- --ignored --nocapture`
    ///
    /// 目的：确认首页栏目块 → 详情页 → 条目的整条链路在真实站点上取得到东西，
    /// 而不是只在夹具上成立。抓取结果按白名单栏目、日期、地区三项核对。
    #[test]
    #[ignore]
    fn live_city_home_fetch_returns_items() {
        let http = crate::intel::UreqFetcher;
        for cfg in [FUYANG_CITY, HUAINAN_CITY] {
            let items = fetch_html_source(&cfg, &http, "无人机", "", "", "2026-12-26", 5)
                .unwrap_or_else(|e| panic!("{} 抓取失败：{:?}", cfg.site_id, e));
            assert!(!items.is_empty(), "{} 未取到任何条目", cfg.site_id);
            for it in &items {
                assert_eq!(it.area, cfg.area, "地区应取自源配置");
                assert!(!it.date.is_empty(), "日期缺失：{}", it.url);
                assert!(
                    cfg.cat_prefixes
                        .iter()
                        .any(|c| it.url.contains(&format!("{}{}/", cfg.detail_prefix, c))),
                    "混入白名单外栏目：{}",
                    it.url
                );
            }
            println!(
                "{} → {} 条；首条：[{}] {}",
                cfg.site_id,
                items.len(),
                items[0].date,
                items[0].title
            );
        }
    }

    /// v3.5.27：皖北七市农业农村局公示源（gov_*）必须逐站登记，且被判为 GovAgri。
    #[test]
    fn gov_agri_cfgs_are_registered_and_typed() {
        for id in [
            "gov_huaibei", "gov_bozhou", "gov_suzhou", "gov_bengbu", "gov_fuyang", "gov_huainan",
            "gov_chuzhou",
        ] {
            let cfg = gov_cfg(id).unwrap_or_else(|| panic!("{} 未登记抓取配置", id));
            assert_eq!(cfg.site_id, id);
            assert!(cfg.fetch_detail, "{} 必须进详情取正文", id);
            assert!(cfg.list_path.starts_with('/'), "{} 列表路径必须是站内绝对路径", id);
            assert!(kind_of(id) == SourceKind::GovAgri, "{} 应判为 GovAgri", id);
            assert!(SourceKind::GovAgri.is_primary(), "公示栏目是公告首发方，归主源");
        }
        assert!(gov_cfg("gov_not_exist").is_none(), "未登记 id 必须返回 None，不得兜底成别的站");
        // 非 gov_ 前缀的老站不受影响（gt 兜底不得被新分支抢走）
        assert!(kind_of("pjwnc") == SourceKind::EnterpriseCms);
        assert!(kind_of("luan") == SourceKind::EpointFulltext);
    }

    /// 淮北列表页：条目链接是绝对地址，标题与日期都取得到（2026-12-26 实页结构）。
    #[test]
    fn gov_huaibei_list_parses_absolute_links() {
        let list = r#"<ul><li><span>2026-12-24</span><a href="https://ny.huaibei.gov.cn/xxfb/tzgg/58067760.html">关于2026年度农机购置与应用补贴资金分配结果的公示</a></li>
                      <li><span>2026-12-20</span><a href="https://ny.huaibei.gov.cn/xxfb/tzgg/58064758.html">关于印发小麦春季田管技术意见的通知</a></li></ul>"#;
        let entries = parse_list_entries_in(list, "/xxfb/tzgg/", &[]);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].date, "2026-12-24");
        assert!(entries[0].title.contains("农机购置与应用补贴"));
        assert_eq!(entries[0].url, "/xxfb/tzgg/58067760.html", "绝对链接按前缀截成站内相对路径，拼基址时不会重复主机");
    }

    /// 详情正文复核：可疑条目补抓详情后按全文重判，正文命中可升级为相关。
    #[test]
    fn verify_bodies_upgrades_suspect_by_detail_text() {
        struct DetailHttp;
        impl Http for DetailHttp {
            fn post_json(&self, _u: &str, _b: &str, _t: Duration) -> Result<String, HttpErr> {
                Err(HttpErr::Status(404, String::new()))
            }
            fn get(&self, u: &str, _t: Duration) -> Result<String, HttpErr> {
                if u.contains("ok") {
                    Ok("<div class=\"content\"><p>本项目采购植保无人机4台，用于小麦一喷三防作业，预算28万元。</p></div>".into())
                } else {
                    Err(crate::intel::HttpErr::Status(500, String::new()))
                }
            }
        }
        let mut items = vec![
            IntelItem {
                key: "gov_huaibei|https://x/ok".into(),
                site_id: "gov_huaibei".into(),
                site_name: "淮北市农业农村局·通知公告".into(),
                title: "关于2026年农机化项目资金分配的公示".into(),
                org: "淮北市农业农村局".into(),
                area: "淮北".into(),
                date: "2026-12-24".into(),
                amount: None,
                url: "https://x/ok".into(),
                relevance: Relevance::Suspect,
                reasons: vec![],
                incomplete: false,
                manual_verdict: false,
                first_seen: "2026-12-26".into(),
                body_head: String::new(),
                native_code: None,
            },
            IntelItem {
                key: "gov_huaibei|https://x/fail".into(),
                site_id: "gov_huaibei".into(),
                site_name: "淮北市农业农村局·通知公告".into(),
                title: "关于印发田管技术意见的通知".into(),
                org: "淮北市农业农村局".into(),
                area: "淮北".into(),
                date: "2026-12-20".into(),
                amount: None,
                url: "https://x/fail".into(),
                relevance: Relevance::Suspect,
                reasons: vec![],
                incomplete: false,
                manual_verdict: false,
                first_seen: "2026-12-26".into(),
                body_head: "短片段".into(),
                native_code: None,
            },
        ];
        let done = verify_bodies(&mut items, &DetailHttp, DETAIL_VERIFY_CAP);
        assert_eq!(done, 1, "只有一条详情可取");
        assert_eq!(items[0].relevance, Relevance::Core, "正文命中应升级: {:?}", items[0].reasons);
        assert!(items[0].body_head.contains("植保无人机"), "body_head 应换成正文全文摘要");
        assert!(items[1].relevance == Relevance::Suspect, "详情取不到的条目不得被臆造成相关");
        assert!(items[1].body_head.contains("短片段"), "失败条目的原片段不得被清空");
    }
}
