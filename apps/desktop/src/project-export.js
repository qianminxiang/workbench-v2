/* v3.5.4 · 单项目过程导出 PNG（竖版长图）
 *
 * 取舍定案（A15）：**SVG + canvas 栅格化**，不用 DOM 转图（html2canvas / dom-to-image 一类）。
 * 依据（三条都是硬约束，不是偏好）：
 *   1) 本仓前端是**零依赖静态文件**（无打包器、无 CDN）。DOM 转图库要么引第三方 JS
 *      （破红线），要么自己实现 DOM→canvas 的绘制树，成本远高于直接产出 SVG。
 *   2) DOM 转图把实时 DOM 序列化进 `foreignObject`，字体/样式要靠浏览器现算：一旦
 *      webview 拿不到字体或样式来源，字形会静默退化；而且外来图片（自定义协议
 *      `convertFileSrc`）会把 canvas 污染成 tainted，`toDataURL` 直接抛安全错误。
 *   3) 竖版长图的数据是纯结构化的（日期、标题、正文、地点、附件数、缩略），
 *      用 `<text>` + `<image data:...>` 自己排版最确定：不触网、无字体外链、
 *      缩略一律走 `project_attachment_data` 返回的 data URL，canvas 永不污染。
 * 所以本模块只做三件事：排版（纯函数）→ 栅格化（canvas）→ 交给后端落盘。
 *
 * 说明：模块不读文件系统、不发网络请求；缩略图数据由壳命令按附件白名单给出。
 */
(function () {
  const PE = {};
  const W = 900;            // 画布逻辑宽度（竖版长图定宽，高度按记录数增长）
  const PAD = 44;           // 页边距
  const CW = W - PAD * 2;   // 内容宽度
  const FONT = "'PingFang SC','Microsoft YaHei','Noto Sans CJK SC',system-ui,-apple-system,sans-serif";

  PE.WIDTH = W;
  PE.FONT = FONT;

  /* ── 文件名（A13）：`项目名-过程-YYYYMMDD.png`，sanitize 与后端同一口径 ── */
  const BAD = /[\\/:*?"<>|]/g;
  PE.sanitizeStem = function sanitizeStem(s) {
    const out = String(s == null ? "" : s)
      .replace(BAD, "_")
      .replace(/[\u0000-\u001f\u007f]/g, "_")
      .trim()
      .replace(/^\.+/, "")
      .trim();
    const cut = Array.from(out).slice(0, 120).join("");
    return cut || "项目";
  };

  PE.exportFileName = function exportFileName(projectName, ymd) {
    const day = String(ymd || "").replace(BAD, "_");
    return `${PE.sanitizeStem(projectName)}-过程-${day || "日期"}.png`;
  };

  /** 本地日期 `YYYYMMDD`（文件名用；不取 UTC，避免跨时区把昨天写进文件名）。 */
  PE.todayYmd = function todayYmd(d) {
    const t = d || new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}`;
  };

  /* ── 文本排版：按字符宽度估算换行（CJK 1em / 半角 0.55em） ── */
  function charW(ch, size) {
    const code = ch.codePointAt(0);
    return code <= 0xff ? size * 0.55 : size;
  }

  // 避头标点：这些字符不能落在行首，宁可把一个标点悬挂在上一行行尾（最多一字符宽）。
  const HANG = "、。，．；：！？）】」』”’》〉…％%·,.;:!?)]}";

  PE.wrapText = function wrapText(text, maxW, size, maxLines) {
    const src = String(text == null ? "" : text);
    const lines = [];
    let line = "";
    let w = 0;
    for (const ch of Array.from(src)) {
      if (ch === "\n") { lines.push(line); line = ""; w = 0; continue; }
      const cw = charW(ch, size);
      if (w + cw > maxW && line) {
        // 标点悬挂：超出一个标点宽度以内就跟着上一行，不把「、。」甩到行首
        const hang = HANG.includes(ch) && (w + cw - maxW) <= size * 1.2;
        if (!hang) { lines.push(line); line = ""; w = 0; }
      }
      line += ch;
      w += cw;
    }
    if (line) lines.push(line);
    const out = lines.length ? lines : [""];
    if (maxLines && out.length > maxLines) {
      const kept = out.slice(0, maxLines);
      kept[maxLines - 1] = kept[maxLines - 1].replace(/…?$/, "…");
      kept[maxLines - 1] = kept[maxLines - 1].slice(0, Math.max(1, kept[maxLines - 1].length - 1)) + "…";
      return kept;
    }
    return out;
  };

  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  const KIND_ZH = { note: "记录", visit: "拜访", bid: "投标", deliver: "交付", milestone: "里程碑" };
  const STAGE_ZH = { planned: "筹备中", active: "推进中", closing: "收尾中", closed: "已结项", archived: "已归档" };

  /* ── 排版核心：返回 { svg, width, height, stats } ──
   * stats 里带上「记录条数 / 图片张数 / 缺失缩略数 / 是否出现绝对路径」的自检信息，
   * 便于界面与测试直接断言（不靠肉眼）。 */
  PE.buildExportSvg = function buildExportSvg(model, opts) {
    const m = model || {};
    const p = m.project || {};
    const o = opts || {};
    const pageNo = o.pageNo || 0;              // 0 = 单图（≤200 条）；>0 = 分页模式
    const pageTotal = o.pageTotal || 0;
    const allNotes = o.allNotes || (m.notes || []);
    const srcNotes = o.notes || (m.notes || []);
    const notes = srcNotes.slice().sort((a, b) => String(a.occurred_at || "").localeCompare(String(b.occurred_at || "")));
    const els = [];
    let y = 0;
    let images = 0;
    let missing = 0;
    const bounds = [];                         // 每条记录结束时的 y（分页切点用）
    const laterPage = pageNo > 1;              // 第 2 页起压缩抬头，把版面留给记录

    const text = (x, yy, size, fill, weight, s, extra) =>
      `<text x="${x}" y="${yy}" font-family="${FONT}" font-size="${size}" fill="${fill}"` +
      `${weight ? ` font-weight="${weight}"` : ""}${extra || ""}>${esc(s)}</text>`;

    // 抬头（第 2 页起压缩：单行标题 + 「续」，把版面让给记录）
    y += PAD;
    if (laterPage) {
      const nl = PE.wrapText(`${p.name || "(无项目名)"}（续）`, CW - 120, 24, 1);
      nl.forEach((ln) => els.push(text(PAD, y + 24, 24, "#111827", "600", ln)));
      y += 44;
    } else {
      const nameLines = PE.wrapText(p.name || "(无项目名)", CW - 150, 30, 2);
      nameLines.forEach((ln, i) => els.push(text(PAD, y + 26 + i * 38, 30, "#111827", "600", ln)));
      y += 26 + nameLines.length * 38 + 6;
    }

    const stageZh = p.stageZh || STAGE_ZH[p.stage] || p.stage || "阶段未知";
    els.push(`<rect x="${PAD}" y="${y - 4}" width="${8 + Array.from(stageZh).length * 15}" height="24" rx="12" fill="#e8f0fe"/>`);
    els.push(text(PAD + 12, y + 14, 14, "#1a56db", "600", stageZh));
    const srcLabel = m.meta && m.meta.sourceLabel ? m.meta.sourceLabel : (p.sourceLabel || "");
    if (srcLabel) {
      const wSrc = 8 + Array.from(srcLabel).length * 14;
      els.push(`<rect x="${PAD + 20 + Array.from(stageZh).length * 15}" y="${y - 4}" width="${wSrc}" height="24" rx="12" fill="#fef3c7"/>`);
      els.push(text(PAD + 32 + Array.from(stageZh).length * 15, y + 14, 13, "#92400e", "600", srcLabel));
    }
    y += 46;

    // 字段区（客户 / 地区 / 负责人 / 计划起止 / 采购人 / 预算 / 线索来源 / 预计采购方式）
    // 分页时只在第 1 页出现：续页重复字段区会挤掉记录空间。
    const meta = m.meta || {};
    if (!laterPage) {
    const fields = [
      ["客户", p.client || meta.buyer],
      ["地区", p.area],
      ["负责人", p.owner],
      ["计划起止", [p.startDate, p.expectEndDate].filter(Boolean).join(" → ")],
      ["来源标注", srcLabel],
      ["采购人", meta.buyer],
      ["预算", meta.budget],
      ["线索来源", meta.leadSource],
      ["预计采购方式", meta.expectMethod],
    ].filter(([, v]) => v);
    const colW = CW / 3;
    fields.forEach((f, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      const fx = PAD + col * colW;
      const fy = y + row * 46;
      els.push(text(fx, fy, 12, "#6b7280", "", f[0]));
      const vLines = PE.wrapText(f[1], colW - 14, 14, 2);
      vLines.forEach((ln, k) => els.push(text(fx, fy + 18 + k * 18, 14, "#111827", "500", ln)));
    });
    y += Math.ceil(fields.length / 3) * 46 + 14;

    if (p.summary) {
      const lines = PE.wrapText(p.summary, CW, 13, 3);
      lines.forEach((ln, i) => els.push(text(PAD, y + 16 + i * 20, 13, "#374151", "", ln)));
      y += lines.length * 20 + 10;
    }
    }

    // 记录条数 + 时间跨度（分页模式改为「本页 / 共 / 第几页」）
    const counts = pageNo > 0
      ? `本页 ${notes.length} 条 · 共 ${allNotes.length} 条 · 第 ${pageNo}/${pageTotal} 页`
      : `记录 ${notes.length} 条 · 时间跨度 ${meta.span || "—"}`;
    els.push(`<rect x="${PAD}" y="${y}" width="${CW}" height="34" rx="8" fill="#f3f4f6"/>`);
    els.push(text(PAD + 12, y + 22, 13, "#374151", "600", counts));
    y += 50;

    const tail = pageNo > 0 ? ` · 第 ${pageNo}/${pageTotal} 页（跨页不断序）` : "";
    els.push(text(PAD, y + 6, 12, "#9ca3af", "", `导出时间 ${esc(m.exportedAt || "")} · 按发生时间正序，不受列表 200 条折叠限制${tail}`));
    y += 26;

    const bodyStart = y;                       // 记录区起点（分页估算首条高度用）

    // 记录（正序，全量）
    notes.forEach((n, idx) => {
      const dateStr = String(n.occurred_at || "").slice(0, 10);
      const timeStr = PE.timeText(n.occurred_at);
      const kindZh = PE.isBuild(n) ? "建档" : (KIND_ZH[n.kind] || n.kind || "");
      els.push(`<line x1="${PAD + 92}" y1="${y}" x2="${PAD + 92}" y2="${y + 8}" stroke="#e5e7eb" stroke-width="2"/>`);
      els.push(text(PAD, y + 14, 13, "#111827", "600", dateStr));
      els.push(text(PAD, y + 32, 11, "#6b7280", "", [timeStr, kindZh].filter(Boolean).join(" · ")));

      const rx = PAD + 104;
      const rw = CW - 104;
      let ry = y;
      if (n.title && !PE.isBuild(n)) {
        const tl = PE.wrapText(n.title, rw, 15, 2);
        tl.forEach((ln) => { els.push(text(rx, ry + 14, 15, "#111827", "600", ln)); ry += 22; });
      }
      if (n.body) {
        const bl = PE.wrapText(n.body, rw, 13, 12);
        bl.forEach((ln) => { els.push(text(rx, ry + 14, 13, "#374151", "", ln)); ry += 19; });
      }
      const metaBits = [n.place, n.kind ? "" : "", n.attachments && n.attachments.length ? `附件 ${n.attachments.length}` : ""]
        .filter(Boolean);
      if (metaBits.length) { els.push(text(rx, ry + 13, 11, "#6b7280", "", metaBits.join(" · "))); ry += 16; }

      // 缩略图：最多 4 张；缺失画占位（A13「缩略缺失画占位、单图失败不中断整图」）
      const thumbs = (n.attachments || []).filter((a) => a && a.dataUrl).slice(0, 4);
      const fails = (n.attachments || []).filter((a) => a && !a.dataUrl).length;
      if (thumbs.length || fails) {
        const th = 64;
        thumbs.forEach((a, i) => {
          els.push(`<image x="${rx + i * (th + 8)}" y="${ry + 4}" width="${th}" height="${th}" preserveAspectRatio="xMidYMid slice" href="${esc(a.dataUrl)}"/>`);
          images += 1;
        });
        if (fails) {
          const ix = rx + thumbs.length * (th + 8);
          els.push(`<rect x="${ix}" y="${ry + 4}" width="${th}" height="${th}" rx="6" fill="#f3f4f6" stroke="#d1d5db"/>`);
          els.push(text(ix + 10, ry + 38, 11, "#9ca3af", "", `缺 ${fails} 张`));
          missing += fails;
        }
        ry += th + 12;
      }
      ry += 10;
      els.push(`<line x1="${PAD}" y1="${ry}" x2="${PAD + CW}" y2="${ry}" stroke="#f1f5f9" stroke-width="1"/>`);
      y = ry + 16;
      if (idx === notes.length - 1) y += 4;
      bounds.push(y);
    });

    // 分页页脚：本页条数 + 页码（单图模式不加）
    if (pageNo > 0) {
      y += 6;
      els.push(`<line x1="${PAD}" y1="${y}" x2="${PAD + CW}" y2="${y}" stroke="#e5e7eb" stroke-width="1"/>`);
      els.push(text(PAD, y + 18, 11, "#9ca3af", "", `第 ${pageNo} 页 / 共 ${pageTotal} 页 · 本页 ${notes.length} 条 · 全量 ${allNotes.length} 条`));
      y += 26;
    }

    y += PAD;
    const height = Math.max(600, Math.ceil(y));
    const body = els.join("");
    const svg = `<?xml version="1.0" encoding="UTF-8"?>` +
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}">` +
      `<rect x="0" y="0" width="${W}" height="${height}" fill="#ffffff"/>${body}</svg>`;
    return { svg, width: W, height, bodyStart, bounds, pageNo, pageTotal, stats: { notes: notes.length, images, missing } };
  };

  /* ── 分页（A12 用户决策：200 条以上自动分多张，每张正文字号保持看得清） ──
   * 判据：单页逻辑高度上限 PAGE_MAX_H（900×6000 ≈ 1:6.7 竖版，栅格化 2 倍后 1800×12000），
   * 切点只落在记录之间（bounds 里每条的结束 y），因此**不会把一条记录劈成两页**。
   * ≤200 条仍出一张单图（与 v3.5.3 行为一致，不给小项目加页）。 */
  PE.PAGE_MAX_H = 6000;
  PE.PAGE_SPLIT_MIN = 200;

  PE.buildExportPages = function buildExportPages(model) {
    const m = model || {};
    const all = (m.notes || []).slice().sort((a, b) => String(a.occurred_at || "").localeCompare(String(b.occurred_at || "")));
    const single = PE.buildExportSvg(m);
    if (all.length <= PE.PAGE_SPLIT_MIN) return [Object.assign({}, single, { pageNo: 1, pageTotal: 1, from: 0, to: all.length })];

    // 各页可用记录高度 = 页高上限 - 该页抬头（第 1 页含字段区/摘要，续页是压缩抬头）- 页脚
    const FOOT_H = 32;                           // 分页页脚：分隔线 + 页码行（buildExportSvg 里 pageNo>0 才加）
    const head1 = PE.buildExportSvg(m, { notes: [], allNotes: all, pageNo: 1, pageTotal: 1 });
    const headN = PE.buildExportSvg(m, { notes: [], allNotes: all, pageNo: 2, pageTotal: 2 });
    const avail1 = PE.PAGE_MAX_H - (head1.bodyStart + PAD + FOOT_H);
    const availN = PE.PAGE_MAX_H - (headN.bodyStart + PAD + FOOT_H);
    const full = PE.buildExportSvg(m, { allNotes: all, pageNo: 1, pageTotal: 1 });   // 只为取每条高度

    const per = full.bounds.map((b, i) => b - (i ? full.bounds[i - 1] : full.bodyStart));
    const ranges = [];
    let i = 0;
    while (i < all.length) {
      const avail = ranges.length === 0 ? avail1 : availN;
      let j = i, h = 0;
      while (j < all.length && h + per[j] <= avail) { h += per[j]; j += 1; }
      if (j === i) j = i + 1;                    // 单条超过页高时也要成页，不许死循环
      ranges.push([i, j]);
      i = j;
    }

    const total = ranges.length;
    return ranges.map(([from, to], k) => {
      const built = PE.buildExportSvg(m, {
        notes: all.slice(from, to), allNotes: all, pageNo: k + 1, pageTotal: total,
      });
      return Object.assign({ pageNo: k + 1, pageTotal: total, from, to }, built);
    });
  };

  /* ── 栅格化：SVG(data URL) → Image → canvas → PNG dataURL ──
   * 只认 data URL 的图片（缩略图由壳命令给出 base64），canvas 不会被污染。 */
  PE.rasterize = function rasterize(svg, w, h, scale) {
    const s = scale || 2;
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          const cv = document.createElement("canvas");
          cv.width = Math.ceil(w * s);
          cv.height = Math.ceil(h * s);
          const ctx = cv.getContext("2d");
          if (!ctx) return reject(Object.assign(new Error("canvas 2d 上下文不可用"), { code: "E_RASTER_CTX" }));
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, cv.width, cv.height);
          ctx.setTransform(s, 0, 0, s, 0, 0);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(cv.toDataURL("image/png"));
        } catch (e) {
          reject(Object.assign(new Error(String(e)), { code: "E_RASTER_DRAW" }));
        }
      };
      img.onerror = () => reject(Object.assign(new Error("SVG 转 Image 失败"), { code: "E_RASTER_LOAD" }));
      img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    });
  };

  /* ── 取数与导出编排（依赖壳命令；纯前端零依赖） ── */
  PE.collect = async function collect(projectId, invoke) {
    const [pg, nt] = await Promise.all([
      invoke("project_get", { id: projectId }),
      invoke("project_notes", { projectId }),
    ]);
    const project = pg && pg.project;
    if (!project) throw Object.assign(new Error("项目不存在"), { code: "E_NO_PROJECT" });
    const notes = (nt && nt.notes) || [];
    const thumbs = {};
    let thumbFails = 0;
    await Promise.all(notes.filter((n) => (n.attachment_count || 0) > 0).map(async (n) => {
      try {
        const r = await invoke("project_attachments", { noteId: n.id });
        thumbs[n.id] = r && r.attachments ? r.attachments : [];
      } catch (_) { thumbs[n.id] = []; }
    }));
    await Promise.all(Object.values(thumbs).flat().map(async (a) => {
      const imgExt = ["png", "jpg", "jpeg", "webp", "gif", "bmp"].includes(String(a.ext || "").toLowerCase());
      if (!imgExt) return;
      try {
        const d = await invoke("project_attachment_data", { noteId: a.note_id, attachmentId: a.id });
        a.dataUrl = d && d.data_url ? d.data_url : null;
      } catch (_) { a.dataUrl = null; thumbFails += 1; }
    }));
    let ext = {};
    try { ext = JSON.parse(project.ext_json || "{}") || {}; } catch (_) { ext = {}; }
    const srcLabel = ext.source_type === "manual" ? "手动建档" : (project.client ? "公告聚合" : "");
    const span = notes.length
      ? `${String(notes[notes.length - 1].occurred_at || "").slice(0, 10)} 前 → ${String(notes.reduce((m, n) => (String(n.occurred_at || "") > m ? String(n.occurred_at) : m), "")).slice(0, 10)}`
      : "—";
    return {
      project: {
        id: project.id, name: project.name, stage: project.stage,
        stageZh: STAGE_ZH[project.stage] || project.stage,
        client: project.client, area: project.area, owner: project.owner,
        startDate: project.start_date, expectEndDate: project.expect_end_date,
        summary: project.summary, sourceLabel: srcLabel,
      },
      notes: notes.map((n) => {
        const atts = (thumbs[n.id] || []).map((a) => Object.assign({}, a, { note_id: n.id }));
        return Object.assign({}, n, { attachments: atts });
      }),
      meta: {
        sourceLabel: srcLabel, buyer: ext.buyer || project.client, budget: ext.budget,
        leadSource: ext.lead_source, expectMethod: ext.expect_method, span,
      },
      thumbFails,
    };
  };

  /** 分页文件名（2026-12-16 决策口径）：单页沿用 `项目名-过程-YYYYMMDD.png`；
   * 多页追加连续编号 `项目名-过程-YYYYMMDD-01.png、-02.png…`（按总页数补零，排序不乱）。
   * 「第 i/n 页」「共 n 页」印在图内页眉/页脚，文件名只留可排序的连续编号。 */
  PE.pageFileName = function pageFileName(projectName, ymd, pageNo, pageTotal) {
    const base = PE.exportFileName(projectName, ymd).replace(/\.png$/i, "");
    const total = Number(pageTotal) || 1;
    if (total <= 1) return `${base}.png`;
    const w = Math.max(2, String(total).length);   // 决策口径至少两位：-01.png、-02.png…
    return `${base}-${String(pageNo).padStart(w, "0")}.png`;
  };

  /** 导出主流程：无记录 → E_NO_NOTES（界面禁用 + 明确文案）；否则分页排版→逐页栅格→逐页落盘。 */
  PE.exportProject = async function exportProject(projectId, invoke, now) {
    const t0 = (performance && performance.now) ? performance.now() : Date.now();
    const model = await PE.collect(projectId, invoke);
    model.exportedAt = new Date().toLocaleString("zh-CN", { hour12: false });
    if (!model.notes.length) {
      throw Object.assign(new Error("该项目还没有过程记录，导出会得到一张空图——请先记录第一次动作。"), { code: "E_NO_NOTES" });
    }
    const pages = PE.buildExportPages(model);
    const pageTotal = pages.length;
    const ymd = PE.todayYmd(now);
    const files = [];
    for (let k = 0; k < pageTotal; k += 1) {
      const pg = pages[k];
      const dataUrl = await PE.rasterize(pg.svg, pg.width, pg.height, 2);
      const fileName = PE.pageFileName(model.project.name, ymd, pg.pageNo || k + 1, pageTotal);
      const res = await invoke("project_export_png", {
        fileName,
        pngBase64: dataUrl,
        projectId,
      });
      files.push({
        pageNo: pg.pageNo || k + 1,
        pageTotal,
        path: res && res.path,
        fileName: (res && res.file_name) || fileName,
        bytes: (res && res.bytes) || 0,
        notes: pg.stats.notes,
        from: pg.from,
        to: pg.to,
        height: pg.height,
      });
    }
    const ms = ((performance && performance.now) ? performance.now() : Date.now()) - t0;
    const counted = files.reduce((a, f) => a + (f.notes || 0), 0);
    const bytes = files.reduce((a, f) => a + (f.bytes || 0), 0);
    const images = pages.reduce((a, p) => a + ((p.stats && p.stats.images) || 0), 0);
    const missing = pages.reduce((a, p) => a + ((p.stats && p.stats.missing) || 0), 0);
    // 分页自检：各页条数之和必须等于全量条数（重不漏）；不等就报错，不许静默出图
    if (counted !== model.notes.length) {
      throw Object.assign(new Error(`分页条数不守恒：各页合计 ${counted} 条，全量 ${model.notes.length} 条`), { code: "E_PAGE_MISMATCH" });
    }
    return {
      pages: pageTotal,
      files,
      path: files.length ? files[files.length - 1].path : "",
      paths: files.map((f) => f.path),
      fileName: files.length ? files[files.length - 1].fileName : "",
      bytes,
      notes: model.notes.length,
      counted,
      images,
      missing,
      thumbFails: model.thumbFails || 0,
      height: Math.max.apply(null, files.map((f) => f.height || 0).concat([0])),
      ms: Math.round(ms),
    };
  };

  /* ── 全年河流导出（v3.5.11）：跨项目、按月摊开的竖版长图 ──
   *  复用同一个排版/栅格/落盘管线（wrapText / rasterize / project_export_png），
   *  差异只在模型：河流没有「项目字段区」，抬头换成全局统计 + 月份节点；按月分组，
   *  月份由记录真实日期归月（与界面同口径，不预置空月份）。
   *  每条记录完整正文（不做 2 行截断）——导出图是拿去分享的，截断等于信息丢失。 */
  /* v3.5.11：与页面 timePart 同口径——没填「发生时刻」的记录，occurred_at 存的是
   * 占位 00:00:00Z（occurred_at_from(date, None) 口径）。导出图里直接切 11..16 位，
   * 就会把假的「00:00」印到 PNG 上（页面卡片已经不显示了，两处口径必须一致）。
   * 零点且秒位也为 0 一律按「未填」处理。 */
  PE.timeText = function timeText(iso) {
    const s = String(iso || "");
    if (s.length < 16) return "";
    const hhmm = s.slice(11, 16);
    if (hhmm === "00:00" && (s.length < 19 || s.slice(17, 19) === "00")) return "";
    return hhmm;
  };

  PE.titleInBody = function titleInBody(n) {
    const t = String((n && n.title) || "").trim();
    const b = String((n && n.body) || "").trim();
    if (!t || !b) return false;
    return b.startsWith(t);
  };

  /* v3.5.13：建档记录（同 project-views.js 的 isBuildNote，口径一致）——导出图里
     类型位显示「建档」，标题不再单独印（标题就是「手动建档」，会与类型重复）。 */
  PE.isBuild = function isBuild(n) {
    if (!n || String(n.kind || "") !== "milestone") return false;
    const t = String(n.title || "").trim();
    if (t === "手动建档" || t === "建档") return true;
    return String(n.body || "").trim().startsWith("来源：手动建档");
  };

  PE.buildRiverSvg = function buildRiverSvg(model) {
    const m = model || {};
    const notes = (m.notes || []).slice()
      .sort((a, b) => String(a.occurred_at || "").localeCompare(String(b.occurred_at || "")));
    const els = [];
    let y = 0;
    let images = 0;
    let missing = 0;
    let thumbsDrawn = 0;

    const text = (x, yy, size, fill, weight, s) =>
      `<text x="${x}" y="${yy}" font-family="${FONT}" font-size="${size}" fill="${fill}"` +
      `${weight ? ` font-weight="${weight}"` : ""}>${esc(s)}</text>`;

    // 抬头：标题 + 全局统计 + 口径说明
    y += PAD;
    els.push(text(PAD, y + 24, 30, "#111827", "600", "全年河流"));
    const names = [...new Set(notes.map((n) => (n.__p && n.__p.name) || n.project_name || "").filter(Boolean))];
    els.push(text(PAD, y + 54, 14, "#374151", "",
      notes.length ? `河流记录了 ${notes.length} 个动作，流经 ${names.length} 个项目` : "河流还没有动作"));
    els.push(text(PAD, y + 76, 12, "#9ca3af", "",
      `导出时间 ${m.exportedAt || ""} · 按发生时间正序 · 月份按记录真实日期归月`));
    y += 96;

    // 按月分组（键 = YYYY-MM，正序）
    const months = new Map();
    notes.forEach((n) => {
      const k = String(n.occurred_at || "").slice(0, 7);
      if (!k) return;
      if (!months.has(k)) months.set(k, []);
      months.get(k).push(n);
    });
    const keys = [...months.keys()].sort();

    keys.forEach((k) => {
      const items = months.get(k);
      const [yy, mm] = k.split("-");
      const monthNames = [...new Set(items.map((n) => (n.__p && n.__p.name) || n.project_name || "").filter(Boolean))];
      els.push(`<circle cx="${PAD + 7}" cy="${y + 10}" r="6" fill="#4689E4"/>`);
      els.push(text(PAD + 24, y + 16, 18, "#111827", "700", `${Number(yy)} 年 ${Number(mm)} 月`));
      const msum = workCount(items, monthNames);
      els.push(text(PAD + 24, y + 36, 11, "#6b7280", "", msum));
      y += 52;

      items.forEach((n) => {
        const dateStr = String(n.occurred_at || "").slice(0, 10);
        const timeStr = PE.timeText(n.occurred_at);
        const kindZh = PE.isBuild(n) ? "建档" : (n.kind ? (KIND_ZH[n.kind] || n.kind) : "");
        const projName = (n.__p && n.__p.name) || n.project_name || "";
        els.push(text(PAD, y + 14, 13, "#111827", "600", dateStr));
        els.push(text(PAD, y + 32, 11, "#6b7280", "", [timeStr, kindZh].filter(Boolean).join(" · ")));

        const rx = PAD + 104;
        const rw = CW - 104;
        let ry = y;
        if (projName) { els.push(text(rx, ry + 14, 13, "#1a56db", "600", projName)); ry += 20; }
        // 标题只在它不是正文前缀时单独出（否则会与正文重复，用户明确指过这个「重复」）
        if (n.title && !PE.isBuild(n) && !PE.titleInBody(n)) {
          PE.wrapText(n.title, rw, 15, 2).forEach((ln) => { els.push(text(rx, ry + 14, 15, "#111827", "600", ln)); ry += 20; });
        }
        if (n.body) {
          PE.wrapText(n.body, rw, 13, 0).forEach((ln) => { els.push(text(rx, ry + 14, 13, "#374151", "", ln)); ry += 19; });
        }
        const bits = [n.place, n.people ? `对接：${n.people}` : "", (n.attachments && n.attachments.length) ? `照片 ${n.attachments.length}` : ""].filter(Boolean);
        if (bits.length) { els.push(text(rx, ry + 13, 11, "#6b7280", "", bits.join(" · "))); ry += 16; }

        const thumbs = (n.attachments || []).filter((a) => a && a.dataUrl).slice(0, 4);
        const fails = (n.attachments || []).filter((a) => a && !a.dataUrl).length;
        if (thumbs.length || fails) {
          const th = 64;
          thumbs.forEach((a, i) => {
            els.push(`<image x="${rx + i * (th + 8)}" y="${ry + 4}" width="${th}" height="${th}" preserveAspectRatio="xMidYMid slice" href="${esc(a.dataUrl)}"/>`);
            images += 1;
          });
          if (fails) {
            const ix = rx + thumbs.length * (th + 8);
            els.push(`<rect x="${ix}" y="${ry + 4}" width="${th}" height="${th}" rx="6" fill="#f3f4f6" stroke="#d1d5db"/>`);
            els.push(text(ix + 10, ry + 38, 11, "#9ca3af", "", `缺 ${fails} 张`));
            missing += fails;
          }
          ry += th + 12;
          thumbsDrawn += thumbs.length ? 1 : 0;
        }
        ry += 8;
        els.push(`<line x1="${PAD}" y1="${ry}" x2="${PAD + CW}" y2="${ry}" stroke="#f1f5f9" stroke-width="1"/>`);
        y = ry + 14;
      });
      y += 14;
    });

    y += PAD - 20;
    els.push(`<line x1="${PAD}" y1="${y}" x2="${PAD + CW}" y2="${y}" stroke="#e5e7eb" stroke-width="1"/>`);
    els.push(text(PAD, y + 22, 11, "#9ca3af", "", `综合工作台 · 全年河流 · 共 ${notes.length} 条记录 · ${keys.length} 个月`));
    y += 34;

    const height = Math.max(600, Math.ceil(y));
    const body = els.join("");
    const svg = `<?xml version="1.0" encoding="UTF-8"?>` +
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}">` +
      `<rect x="0" y="0" width="${W}" height="${height}" fill="#ffffff"/>${body}</svg>`;
    return { svg, width: W, height, stats: { notes: notes.length, images, missing, months: keys.length, thumbsDrawn } };
  };

  /** 月份小结：与界面同句式「N 个动作 · 活跃项目 P1 / P2（等 N 个）」 */
  function workCount(items, names) {
    const namesZh = names.length <= 3 ? names.join(" / ") : `${names.slice(0, 3).join(" / ")}（等 ${names.length} 个）`;
    return `${items.length} 个动作${namesZh ? ` · 活跃项目 ${namesZh}` : ""}`;
  }

  /** 河流导出编排：取缩略（每注最多 2 张、全图上限 40 张，避免长图变慢）→ 排版 → 栅格 → 落盘。
   *  无记录直接报 E_NO_NOTES，不出空图。 */
  PE.exportRiver = async function exportRiver(riverNotes, invoke, now, opts) {
    const t0 = (performance && performance.now) ? performance.now() : Date.now();
    const o = opts || {};
    const cap = Number(o.imageCap) || 40;
    const perNote = Number(o.perNote) || 2;
    const src = (riverNotes || []).slice();
    if (!src.length) {
      throw Object.assign(new Error("河流还没有过程记录，导出会得到一张空图——请先记录第一次动作。"), { code: "E_NO_NOTES" });
    }
    let budget = cap;
    const notes = [];
    for (const n of src) {
      const atts = [];
      if (budget > 0 && (n.attachment_count || 0) > 0) {
        try {
          const r = await invoke("project_attachments", { noteId: n.id });
          const list = (r && r.attachments) || [];
          const imgs = list.filter((a) => IMG_EXT.includes(String(a.ext || "").toLowerCase()));
          for (const a of imgs.slice(0, perNote)) {
            if (budget <= 0) break;
            try {
              const d = await invoke("project_attachment_data", { noteId: n.id, attachmentId: a.id });
              if (d && d.data_url) { atts.push(Object.assign({}, a, { dataUrl: d.data_url })); budget -= 1; }
              else { atts.push(Object.assign({}, a, { dataUrl: null, ext: a.ext })); }
            } catch (_) { atts.push(Object.assign({}, a, { dataUrl: null })); }
          }
        } catch (_) { /* 附件读不到不中断整图 */ }
      }
      notes.push(Object.assign({}, n, { attachments: atts }));
    }
    const model = {
      notes,
      exportedAt: new Date().toLocaleString("zh-CN", { hour12: false }),
    };
    const built = PE.buildRiverSvg(model);
    const dataUrl = await PE.rasterize(built.svg, built.width, built.height, 2);
    const fileName = `全年河流-${PE.todayYmd(now)}.png`;
    const res = await invoke("project_export_png", { fileName, pngBase64: dataUrl, projectId: null });
    const ms = ((performance && performance.now) ? performance.now() : Date.now()) - t0;
    const path = (res && res.path) || "";
    return {
      pages: 1,
      files: [{ pageNo: 1, pageTotal: 1, path, fileName: (res && res.file_name) || fileName, bytes: (res && res.bytes) || 0, notes: built.stats.notes }],
      path,
      paths: [path],
      fileName: (res && res.file_name) || fileName,
      bytes: (res && res.bytes) || 0,
      notes: built.stats.notes,
      counted: built.stats.notes,
      images: built.stats.images,
      missing: built.stats.missing,
      months: built.stats.months,
      height: built.height,
      ms: Math.round(ms),
    };
  };

  const IMG_EXT = ["png", "jpg", "jpeg", "webp", "gif", "bmp"];

  window.__PE = PE;
})();
