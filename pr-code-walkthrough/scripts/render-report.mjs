#!/usr/bin/env node
// Render structured, source-anchored walkthrough content into one offline HTML file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const e = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fail = message => { throw new Error(message); };
const str = (value, label) => typeof value === 'string' && value.trim() ? value : fail(`${label}: expected nonempty text`);
const arr = (value, label) => Array.isArray(value) ? value : fail(`${label}: expected an array`);
const optional = value => value === undefined ? '' : e(value);
function webUrl(value, label) {
  const url = new URL(str(value, label));
  if (!['https:', 'http:'].includes(url.protocol)) fail(`${label}: expected HTTP(S) URL`);
  if (url.username || url.password) fail(`${label}: URL must not contain credentials`);
  return url.href.replace(/\/$/, '');
}
function fullSha(value, label) {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)) fail(`${label}: expected a full commit SHA`);
  return value.toLowerCase();
}
function cli(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!['--data', '--output', '--repo'].includes(key) || !argv[i + 1] || argv[i + 1].startsWith('--')) fail(`Unknown or incomplete argument: ${key}`);
    if (result[key.slice(2)]) fail(`Duplicate argument: ${key}`);
    result[key.slice(2)] = argv[++i];
  }
  if (!result.data || !result.output) fail('Usage: node render-report.mjs --data review.json [--repo source-repository] --output report.html');
  return result;
}

export function renderReport(data, {repo, dataDir = process.cwd()} = {}) {
  const snapshot = typeof data.snapshot === 'string' ? JSON.parse(fs.readFileSync(path.resolve(dataDir, data.snapshot), 'utf8')) : data.snapshot;
  if (!snapshot || typeof snapshot !== 'object') fail('snapshot: expected snapshot object or relative JSON path');
  const head = fullSha(snapshot.headSha, 'snapshot.headSha');
  const base = fullSha(snapshot.diffBaseSha, 'snapshot.diffBaseSha');
  const repoUrl = webUrl(snapshot.repoUrl, 'snapshot.repoUrl').replace(/\.git$/, '');
  const provider = str(snapshot.provider, 'snapshot.provider').toLowerCase();
  if (!['github', 'gitcode', 'gitlab'].includes(provider)) fail('snapshot.provider: use github, gitcode, or gitlab; add a verified source URL adapter for another host');
  const sourceKind = snapshot.sourceKind ?? 'pr';
  if (!['pr', 'commit'].includes(sourceKind)) fail('snapshot.sourceKind: expected pr or commit');
  if (sourceKind === 'commit' && snapshot.prUrl !== undefined) fail('A commit snapshot cannot also declare snapshot.prUrl');
  const isCommit = sourceKind === 'commit';
  const sourceUrl = isCommit
    ? `${repoUrl}${provider === 'gitlab' ? '/-/commit/' : '/commit/'}${head}`
    : webUrl(snapshot.prUrl, 'snapshot.prUrl');
  const sourceLabel = isCommit ? '最终提交' : provider === 'gitlab' ? 'Merge Request' : 'Pull Request';
  const openSourceLabel = isCommit ? '打开最终提交 ↗' : `打开 ${sourceLabel} ↗`;
  const reportType = isCommit ? '提交代码讲解' : provider === 'gitlab' ? 'MR 代码讲解' : 'PR 代码讲解';
  str(snapshot.capturedAt, 'snapshot.capturedAt');
  const title = str(data.title, 'title');
  const subtitle = str(data.subtitle, 'subtitle');
  const opening = str(data.opening, 'opening');
  const inventory = arr(snapshot.files, 'snapshot.files');
  if (!inventory.length) fail('snapshot.files must contain at least one changed file');
  const byPath = new Map();
  for (const [i, file] of inventory.entries()) {
    str(file.path, `snapshot.files[${i}].path`);
    str(file.status, `snapshot.files[${i}].status`);
    if (byPath.has(file.path)) fail(`Duplicate snapshot file: ${file.path}`);
    byPath.set(file.path, file);
  }
  const files = arr(data.files, 'files');
  const exclusions = arr(data.exclusions ?? [], 'exclusions');
  const accounted = new Set();
  for (const file of [...files, ...exclusions]) {
    str(file.path, 'file/exclusion.path');
    if (!byPath.has(file.path)) fail(`Not a changed file: ${file.path}`);
    if (accounted.has(file.path)) fail(`File covered more than once: ${file.path}`);
    accounted.add(file.path);
  }
  for (const file of inventory) if (!accounted.has(file.path)) fail(`Unaccounted changed file: ${file.path}`);
  exclusions.forEach(item => str(item.reason, `exclusion ${item.path}.reason`));
  const cache = new Map();
  const source = (revision, file) => {
    if (!repo) fail('Source validation/extraction requires --repo');
    const key = `${revision}:${file}`;
    if (!cache.has(key)) {
      let text;
      try { text = execFileSync('git', ['show', key], {cwd: repo, encoding:'utf8', maxBuffer:64 * 1024 * 1024}); }
      catch { fail(`Cannot read pinned source ${key}`); }
      if (text.includes('\0')) fail(`Binary source cannot have a line anchor: ${file}`);
      const lines = text.split(/\r?\n/);
      if (lines.at(-1) === '') lines.pop();
      cache.set(key, lines);
    }
    return cache.get(key);
  };
  let anchorCount = 0;
  function anchor(a, ownerPath) {
    if (!a || !['old', 'new'].includes(a.side)) fail('anchor.side: expected old or new');
    const revision = fullSha(a.revision, 'anchor.revision');
    const expected = a.side === 'new' ? head : base;
    if (revision !== expected) fail(`Anchor revision does not match ${a.side} snapshot: ${revision}`);
    str(a.path, 'anchor.path');
    if (!Number.isInteger(a.line) || a.line < 1) fail(`Invalid source line: ${a.path}:${a.line}`);
    const matches = inventory.filter(file => (a.side === 'old' ? (file.oldPath ?? file.path) : file.path) === a.path && !(a.side === 'old' && file.status.startsWith('A')) && !(a.side === 'new' && file.status.startsWith('D')));
    const matched = ownerPath ? matches.find(file => file.path === ownerPath) : matches[0];
    if (!matched && (ownerPath || !repo)) fail(`Anchor path not on declared snapshot side: ${a.side}:${a.path}`);
    // Narrative evidence may refer to unchanged supporting code, when its pinned source is available.
    if (matched?.binary) fail(`Binary source cannot have a line anchor: ${a.path}`);
    if (repo && a.line > source(revision, a.path).length) fail(`Anchor exceeds source length: ${a.path}:${a.line}`);
    anchorCount++;
    const encoded = a.path.split('/').map(encodeURIComponent).join('/');
    const prefix = provider === 'gitlab' ? '/-/blob/' : '/blob/';
    return `${repoUrl}${prefix}${revision}/${encoded}#L${a.line}`;
  }
  const link = (url, label, cls = '') => `<a${cls ? ` class="${cls}"` : ''} href="${e(url)}" target="_blank" rel="noreferrer">${e(label)}</a>`;
  const references = anchors => anchors === undefined ? '' : `<p class="annotation">${arr(anchors, 'block.anchors').map(a => link(anchor(a), `${a.path}:L${a.line}`)).join(' · ')}</p>`;
  function block(b, index) {
    if (!b || typeof b !== 'object') fail(`slide block ${index}: expected object`);
    const text = () => e(str(b.text, `block ${b.type}.text`));
    let html;
    switch (b.type) {
      case 'paragraph': html = `<p>${text()}</p>`; break;
      case 'lead': html = `<p class="lead">${text()}</p>`; break;
      case 'callout': html = `<div class="statement">${text()}</div>`; break;
      case 'list': html = `<div class="review-points">${b.title ? `<h3>${e(b.title)}</h3>` : ''}<ul>${arr(b.items, 'list.items').map(t => `<li>${e(str(t, 'list item'))}</li>`).join('')}</ul></div>`; break;
      case 'columns':
      case 'definitions': {
        const items = arr(b.items, `${b.type}.items`);
        if (!items.length) fail(`${b.type}.items cannot be empty`);
        html = `<div class="${b.type === 'definitions' ? 'definition-grid' : items.length === 3 ? 'three' : 'two'}">${items.map(item => `<div>${item.eyebrow ? `<span class="mini-label">${e(item.eyebrow)}</span>` : ''}<h3>${e(str(item.title, 'column.title'))}</h3>${arr(item.paragraphs ?? [], 'column.paragraphs').map(t => `<p>${e(str(t, 'column paragraph'))}</p>`).join('')}</div>`).join('')}</div>`;
        break;
      }
      case 'flow': html = `<div class="flow-row">${arr(b.items, 'flow.items').map(item => `<div>${e(str(typeof item === 'string' ? item : item.title, 'flow item'))}${typeof item === 'object' && item.detail ? `<small>${e(item.detail)}</small>` : ''}</div>`).join('<span aria-hidden="true">→</span>')}</div>`; break;
      case 'table': {
        const headers = arr(b.headers, 'table.headers');
        if (!headers.length) fail('table.headers cannot be empty');
        const rows = arr(b.rows, 'table.rows');
        rows.forEach(row => { if (!Array.isArray(row) || row.length !== headers.length) fail('table rows must match headers'); });
        html = `<div class="table-scroll"><table><thead><tr>${headers.map(t => `<th scope="col">${e(str(t, 'table header'))}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(t => `<td>${e(t)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
        break;
      }
      default: fail(`Unsupported slide block type: ${b.type}`);
    }
    return html + references(b.anchors);
  }
  const slides = arr(data.slides, 'slides');
  if (!slides.length) fail('slides must contain at least one story page');
  const slideHtml = slides.map((slide, i) => `<article class="slide" id="slide-${i + 1}"><div class="slide-kicker">${optional(slide.kicker)}<span>${String(i + 1).padStart(2, '0')} / ${String(slides.length).padStart(2, '0')}</span></div><h2>${e(str(slide.title, 'slide.title'))}</h2>${arr(slide.blocks, 'slide.blocks').map(block).join('')}${slide.speakerNotes ? `<details class="speaker-notes"><summary>讲述提示</summary><p>${e(slide.speakerNotes)}</p></details>` : ''}</article>`).join('\n');
  const fileHtml = files.map((file, i) => {
    for (const field of ['stage','purpose','talk']) str(file[field], `file ${file.path}.${field}`);
    const steps = arr(file.steps ?? [], `file ${file.path}.steps`);
    // Empty or binary files can be described without a nonexistent line anchor.
    const item = byPath.get(file.path);
    const side = item.status.startsWith('D') ? 'old' : 'new';
    const revision = side === 'old' ? base : head;
    const sourcePath = side === 'old' ? (item.oldPath ?? item.path) : item.path;
    const encoded = sourcePath.split('/').map(encodeURIComponent).join('/');
    const url = `${repoUrl}${provider === 'gitlab' ? '/-/blob/' : '/blob/'}${revision}/${encoded}`;
    const stepsHtml = steps.map(step => {
      const sourceLink = step.anchor ? link(anchor(step.anchor, file.path), `${step.anchor.side === 'old' ? '旧 ' : ''}L${step.anchor.line}`, 'line-link') : item.binary ? '' : fail(`Text-file step requires anchor: ${file.path}`);
      return `<li><div>${sourceLink}<b>${e(str(step.title, 'step.title'))}</b></div><p>${e(str(step.note, 'step.note'))}</p></li>`;
    }).join('');
    return `<details class="file-entry" id="file-${i + 1}" data-search="${e(`${file.path} ${file.purpose} ${file.stage}`)}"><summary><span class="file-num">${String(i + 1).padStart(2,'0')}</span><span class="file-title"><b>${e(path.posix.basename(file.path))}</b><span>${e(file.stage)}</span></span><span class="file-summary">${e(file.purpose)}</span><span class="chevron" aria-hidden="true">＋</span></summary><div class="file-body"><div class="source-path"><code>${e(file.path)}${item.oldPath ? ` ← ${e(item.oldPath)}` : ''}</code>${link(url, `查看固定版本源码${side === 'old' ? '（删除前）' : ''} ↗`)}</div><p class="file-role">${e(file.purpose)}</p>${steps.length ? `<h4>文件内介绍顺序</h4><ol class="steps">${stepsHtml}</ol>` : '<p class="annotation">此文件按整体变更说明，无行级定位。</p>'}<div class="say"><span>可以这样介绍</span><p>“${e(file.talk)}”</p></div></div></details>`;
  }).join('\n');
  const snippets = arr(data.snippets ?? [], 'snippets');
  if (snippets.length && !repo) fail('snippets require --repo so excerpts are extracted from pinned Git objects');
  const snippetHtml = snippets.map(item => {
    const url = anchor(item.anchor);
    const start = item.anchor.line;
    if (!Number.isInteger(item.endLine) || item.endLine < start) fail('snippet.endLine must be an integer >= anchor.line');
    const lines = source(item.anchor.revision, item.anchor.path);
    if (item.endLine > lines.length) fail(`Snippet exceeds source length: ${item.anchor.path}`);
    return `<details class="snippet"><summary>${e(str(item.title, 'snippet.title'))} · ${e(item.anchor.path)} L${start}–${item.endLine}</summary><p>${link(url, '查看固定提交源码 ↗')}</p><pre><code>${lines.slice(start - 1, item.endLine).map((text, i) => `<span class="code-line"><span class="ln">${start + i}</span>${e(text)}</span>`).join('')}</code></pre></details>`;
  }).join('');
  const agenda = arr(data.agenda ?? [], 'agenda');
  const agendaHtml = agenda.map((item, i) => `<div class="agenda-item"><em>${String(i + 1).padStart(2,'0')}</em><b>${e(str(item.title, 'agenda.title'))}</b><p>${e(str(item.detail, 'agenda.detail'))}</p>${item.duration ? `<small>${e(item.duration)}</small>` : ''}</div>`).join('');
  const questions = arr(data.questions ?? [], 'questions');
  const qaHtml = questions.map(item => `<article class="qa-item"><h3>${e(str(item.question, 'question.question'))}</h3><p>${e(str(item.answer, 'question.answer'))}</p></article>`).join('');
  const validation = data.validation ?? {};
  const checks = arr(validation.checks ?? [], 'validation.checks');
  const limitations = arr(validation.limitations ?? [], 'validation.limitations');
  const verification = data.verification ?? snapshot.verification ?? '本报告对应所列代码快照；远端最新状态需另行核验。';
  if (typeof verification !== 'string') fail('verification must be plain text');
  const stages = new Set(files.map(file => file.stage));
  const testCount = inventory.filter(file => file.isTest === true).length;
  const excludedHtml = exclusions.length ? `<details class="excluded-files"><summary>未展开的文件及原因（${exclusions.length}）</summary><ul>${exclusions.map(item => `<li><code>${e(item.path)}</code>：${e(item.reason)}</li>`).join('')}</ul></details>` : '';
  const css = fs.readFileSync(path.resolve(here, '../assets/report.css'), 'utf8');
  const js = fs.readFileSync(path.resolve(here, '../assets/report.js'), 'utf8');
  const brand = data.brand ?? new URL(repoUrl).pathname.replace(/^\//, '');
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${e(title)} · ${reportType}</title><style>${css}</style></head><body>
<header class="topbar"><div class="brand">${e(brand)}</div><nav aria-label="报告导航"><a href="#route">汇报主线</a><a href="#files">逐文件讲解</a>${questions.length ? '<a href="#questions">评审问答</a>' : ''}</nav><div class="toolbar"><button id="notes-button" type="button" aria-pressed="false">显示讲述提示</button><button id="print-button" type="button">打印 / PDF</button><button id="present-button" class="primary" type="button" aria-pressed="false">进入汇报模式</button></div></header>
<main><section class="hero"><div><div class="eyebrow">Design Walkthrough · Code Review</div><h1>${e(title)}</h1><p>${e(subtitle)}</p></div><aside class="version"><b>固定版本 · 代码快照</b>${link(sourceUrl, openSourceLabel)}<p>HEAD<br><code>${head}</code></p><p>Diff base<br><code>${base}</code></p><p>快照时间：${e(snapshot.capturedAt)}</p><p>${e(verification)}</p></aside></section>
<div class="scope"><span><strong>${files.length}</strong>个文件逐一覆盖</span><span><strong>${slides.length}</strong>页汇报主线</span><span><strong>${stages.size}</strong>组讲解顺序</span><span>共 ${inventory.length} 个改动文件，识别测试文件 ${testCount} 个；未展开 ${exclusions.length} 个</span><span>离线单文件 · 无外部资源依赖</span></div>
<section id="route"><div class="section-head"><h2>建议这样开始介绍</h2><p>先建立整体设计，再沿代码展开。</p></div><div class="opening"><h3>开场话术</h3><p>“${e(opening)}”</p></div>${agenda.length ? `<div class="agenda">${agendaHtml}</div>` : ''}</section>
<section id="story"><div class="section-head story-head"><h2>汇报主线</h2><p>顶部按钮进入逐页模式，支持方向键与 Esc。</p></div>${slideHtml}</section>
<section id="files"><div class="section-head"><h2>逐文件讲解：按这个顺序开代码</h2><p>每个文件包含作用、内部阅读顺序与可口述说明。</p></div>${data.routeNote ? `<p class="route-note">${e(data.routeNote)}</p>` : ''}<div class="files-tools"><input id="file-search" type="search" aria-label="筛选讲解文件" placeholder="按文件名、模块或作用筛选"><button id="expand-files" type="button">全部展开</button><button id="collapse-files" type="button">全部收起</button><span class="count" id="file-count" aria-live="polite">${files.length} / ${files.length} 个文件</span></div><div id="file-list">${fileHtml}</div><p id="empty-search" class="empty-search" hidden>没有匹配文件。</p>${excludedHtml}</section>
${snippets.length ? `<section id="snippets"><div class="section-head"><h2>评审时可直接展示的关键片段</h2><p>从标注的新旧固定提交提取，行号与对应源码一致。</p></div>${snippetHtml}</section>` : ''}
${questions.length ? `<section id="questions"><div class="section-head"><h2>评审中常见的问题</h2><p>围绕最终代码的行为、依据与边界。</p></div><div class="qa-grid">${qaHtml}</div></section>` : ''}
<footer class="closing"><p>来源：${link(sourceUrl, sourceLabel)}；HEAD <code>${head}</code>；Diff base <code>${base}</code>。</p><p>覆盖：${inventory.length} 个改动文件 = ${files.length} 个讲解文件 + ${exclusions.length} 个明确排除文件。${repo ? `已核验 ${anchorCount} 个行级源码锚点。` : '未提供源码仓库，行号未经过 Git 对象验证。'}</p>${checks.length ? `<p>已完成的检查：${checks.map(t => e(str(t, 'validation check'))).join('；')}。</p>` : ''}${limitations.length ? `<p>验证范围与限制：${limitations.map(t => e(str(t, 'validation limitation'))).join('；')}。</p>` : ''}<p>文件分类用于覆盖核对；存在测试代码不代表测试已通过。</p></footer></main>
<div class="pager" aria-label="汇报翻页"><button id="prev-slide" type="button">← 上一页</button><span id="page-label" aria-live="polite">1 / ${slides.length}</span><button id="next-slide" type="button">下一页 →</button><span class="hint">方向键翻页 · Esc 返回全文</span></div><noscript><p class="noscript">脚本未启用：正文和逐文件讲解仍可阅读；逐页汇报、筛选和批量展开需要启用 JavaScript。</p></noscript><script>${js}</script></body></html>`;
  return {html, summary:{headSha:head, diffBaseSha:base, files:files.length, exclusions:exclusions.length, slides:slides.length, anchors:anchorCount, sourceValidated:Boolean(repo)}};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = cli(process.argv.slice(2));
    const inputPath = path.resolve(args.data);
    const data = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
    const result = renderReport(data, {repo:args.repo ? path.resolve(args.repo) : undefined, dataDir:path.dirname(inputPath)});
    const output = path.resolve(args.output);
    if (output === inputPath) fail('Output must not overwrite the input JSON');
    fs.mkdirSync(path.dirname(output), {recursive:true});
    fs.writeFileSync(output, result.html, 'utf8');
    console.log(JSON.stringify({output, bytes:Buffer.byteLength(result.html), ...result.summary}, null, 2));
  } catch (error) {
    console.error(`Report error: ${error.message}`);
    process.exitCode = 1;
  }
}
