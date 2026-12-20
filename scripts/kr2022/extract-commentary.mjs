#!/usr/bin/env node
// 2022 개정 교육과정(교육부 고시 제2022-33호) 별책 원문에서 "성취기준 해설", "성취기준 적용 시 고려 사항",
// "내용 체계 표"를 뽑아 data/kr-2022/commentary.json, content-system.json 으로 만든다.
//
// 사용법:
//   node scripts/kr2022/extract-commentary.mjs --raw-dir <원문 폴더>
//        [--out-dir data/kr-2022] [--sources <sources.json>] [--standards <standards.json>] [--no-report]
//
// 원칙(extract-standards.mjs 와 같다)
// - 파일마다 sha256을 sources.json 과 대조하고, 다르면 중단한다(loadVerified).
// - 해설·고려 사항 문단은 HWP 문단 텍스트를 그대로 쓰고 앞뒤 공백만 지운다. 요약·고쳐 쓰기·채워 쓰기를 하지 않는다.
//   해설이 없는 성취기준은 commentary: null 로 둔다.
// - 수식은 extract-standards.mjs 의 renderEquations 방식을 그대로 따른다.
// - standards.json 은 읽기만 한다. 원문에서 다시 센 성취기준이 standards.json 과 어긋나면 중단한다.
// - 내용 체계 표는 HWP 표의 칸(행·열·합침)을 그대로 읽는다. 읽지 못한 표는 이유와 함께 content-system.json
//   의 unreadTables 에 칸 그대로 남기고 보고서에도 적는다.
import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hwpParagraphs, hwpBlocks } from './lib/hwp5.mjs';
import {
  extractBook, loadVerified, normalizeCode, renderEquations, COPYRIGHT_BASIS,
  CODE_AT_START, DOMAIN_HEADING, SECTION_RESET,
} from './extract-standards.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

function parseArgs(argv) {
  const args = { outDir: join(repoRoot, 'data/kr-2022') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--raw-dir') args.rawDir = argv[++i];
    else if (a === '--out-dir') args.outDir = argv[++i];
    else if (a === '--sources') args.sources = argv[++i];
    else if (a === '--standards') args.standards = argv[++i];
    else if (a === '--no-report') args.noReport = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!args.rawDir) throw new Error('--raw-dir <dir> is required');
  args.sources ??= join(args.outDir, 'sources.json');
  args.standards ??= join(args.outDir, 'standards.json');
  return args;
}

// ---- 해설·고려 사항 제목 ----------------------------------------------------
const SP = '[\\s\\u3000]*';
const H_EXPL = new RegExp(`^\\(가\\)${SP}성취기준${SP}해설`);
const H_CONS = new RegExp(`^\\(나\\)${SP}(영역${SP})?성취기준${SP}적용${SP}시${SP}고려${SP}사항`);
const NONE_MARK = /^<?\s*없음\s*>?$/;
const BRACKET_ONLY = /^\[([^\]]+)\]$/;
const INNER_CODE = /^(\d{1,2})([^\[\]\s\d–−‐-][^\[\]\s]*?)-?(\d{2})[-–−‐](\d{2})(?:[∼~](\d{2})|((?:\s*[,/]\s*\d{2})+))?$/;

// 영역 소제목 "(n) 이름". 해설·고려 사항 문단이 "(1) …"로 시작하는 긴 문장일 때는 제목으로 보지 않는다.
// 영역 제목 뒤에는 성취기준 목록(extractBook 이 성취기준으로 센 줄)이나 목록 머리 기호가 온다.
// 뒤가 목록이 아니라 해설·고려 사항 본문이면 제목이 아니다. 해설 문단도 코드로 시작하므로 코드 모양만으로는 가리지 못한다.
export function followedByList(next, nextIsStandardRow) {
  // 파일 끝(뒤에 아무것도 없음)의 문단은 제목일 근거가 없으므로 본문으로 본다.
  if (next === null || next === undefined) return false;
  return nextIsStandardRow || /^\[(초등학교|중학교|고등학교)/.test(next) || /^[\ue000-\uf8ff\u{f0000}-\u{ffffd}]/u.test(next);
}

// 성취기준 코드를 적으려다 틀린 것처럼 보이는 토큰(숫자+글자로 시작하고 두 자리 숫자를 포함). "[1단계]" 같은 일반 대괄호는 아니다.
export function looksLikeCodeToken(lead) {
  return /^\[+\d{1,2}[가-힣A-Za-z(Ⅰ-Ⅲ]/.test(lead) && lead.includes(']') && /\d{2}/.test(lead);
}

// 맨 앞이 성취기준 코드처럼 생겼지만(예: "[9사(일사]11-01]에서는") parseLeader 가 읽지 못한 문단
export function codeLikeLead(s) {
  return looksLikeCodeToken(s.split(/\s/)[0]);
}

export function isDomainHeading(s) {
  return DOMAIN_HEADING.test(s) && !CODE_AT_START.test(s) && s.length <= 60 && !/[.。]$/.test(s);
}

/**
 * 문단 맨 앞의 성취기준 코드 표기를 읽는다. 지원하는 꼴:
 *  "[4사01-01]은 …", "[a], [b] …", "[a][b] …", "[a]~[b] …", "[4과09-01∼02] …", "[12전자01-01,03] …", "[9체02-01, 04, 07] …",
 *  "[9생일05-01/02/04] …"(뒷자리만 나열), "[[9환01-01] …"(여는 대괄호 중복 오기)
 * 반환: null 또는 { leader, tokens: [{ code, rangeEnd, extra, joinNext }] }.
 *   코드 나열 중간에 읽지 못하는 코드가 있으면 incomplete: true, badToken 이 붙는다(부분 성공으로 쓰면 안 된다).
 *   extra: 뒷자리만 나열된 같은 계열의 번호들(예: ["04", "07"]).
 *   joinNext: 다음 코드와의 관계 'list' | 'range' | null. rangeEnd 는 "∼02" 꼴의 끝 번호.
 */
export function parseLeader(s) {
  let pos = s.startsWith('[[') ? 1 : 0;
  let end = 0;
  const tokens = [];
  let incomplete = false;
  let badToken = null;
  for (;;) {
    const m = s.slice(pos).match(/^\[([^\[\]]+)\]/);
    if (!m) break;
    const inner = m[1].trim();
    const c = inner.match(INNER_CODE);
    if (!c) break;
    // 코드 표기는 standards.json 과 같은 규칙으로 정규화한다(대시 변형 → '-').
    const code = normalizeCode(`[${inner.replace(/(?:[∼~]\d{2}|(?:\s*[,/]\s*\d{2})+)$/, '')}]`);
    const extra = c[6] ? c[6].match(/\d{2}/g) : [];
    tokens.push({ code, rangeEnd: c[5] ?? null, extra, joinNext: null });
    pos += m[0].length;
    end = pos;
    // 다음 토큰이 실제로 유효한 코드일 때만 이음 관계와 위치를 확정한다.
    const sep = s.slice(pos).match(/^(\s*,\s*|\s*[~∼]\s*|)/)[1];
    const after = pos + sep.length;
    const np = s.startsWith('[[', after) ? after + 1 : after;
    const nm = s.slice(np).match(/^\[([^\[\]]+)\]/);
    if (nm && INNER_CODE.test(nm[1].trim())) {
      tokens[tokens.length - 1].joinNext = /[~∼]/.test(sep) ? 'range' : 'list';
      pos = np;
      continue;
    }
    // 다음이 코드처럼 생겼지만 읽히지 않으면 부분 판독이다. 호출한 쪽이 문단을 분리해 보고한다.
    const lead = s.slice(after).split(/\s/)[0];
    if (looksLikeCodeToken(lead)) {
      incomplete = true;
      badToken = lead.slice(0, lead.lastIndexOf(']') + 1);
    }
    break;
  }
  if (!tokens.length) return null;
  const out = { leader: s.slice(0, end).trim(), tokens };
  if (incomplete) Object.assign(out, { incomplete, badToken });
  return out;
}

const trimText = (raw) => raw.trim();

function withEquations(raw) {
  const eq = renderEquations(trimText(raw));
  return { text: eq.text, warning: eq.warning };
}

// ---- 한 별책의 해설·고려 사항 ------------------------------------------------
/**
 * @param paragraphs hwpParagraphs 결과
 * @param rows extractBook 결과(성취기준 목록, index = 문단 번호)에 id 를 붙인 것
 * 반환: { commentaryByStandard: Map(id → {paragraphs, leader, attachment, sharedWith, warnings}),
 *         notes: [...], orphans: [...], noneMarkers: n, ambiguousHeadings: [...] }
 */
export function extractBookCommentary(paragraphs, rows) {
  const byStandard = new Map();
  const notes = [];
  const orphans = [];
  const ambiguous = [];
  const codeLike = [];
  let blockStart = -1;
  let mode = null;
  let note = null;
  let last = null; // 마지막으로 해설 문단을 붙인 항목(이어지는 문단용)

  // 해설 자리에서 붙일 곳이 없는 문단은 수식 처리를 거쳐 보존한다.
  const addOrphan = (raw) => {
    const par = withEquations(raw);
    note.explOrphans.push(par.text);
    if (par.warning) note.warnings.push(par.warning);
  };

  const rowIndexes = new Set(rows.map((r) => r.index));
  const blockRows = (headIndex) => rows.filter((r) => r.index > blockStart && r.index < headIndex);

  const finish = () => {
    if (note) notes.push(note);
    note = null;
    mode = null;
    last = null;
  };

  const attach = (rowsHit, par, leader, attachment, warn) => {
    for (const r of rowsHit) {
      const e = byStandard.get(r.id) ?? { paragraphs: [], leaders: [], attachment, sharedWith: [], shares: [], warnings: [] };
      e.paragraphs.push(par);
      e.leaders.push(leader);
      e.shares.push({ leader, ids: rowsHit.map((x) => x.id), continuation: false });
      e.sharedWith = [...new Set([...e.sharedWith, ...(rowsHit.length > 1 ? rowsHit.map((x) => x.id) : [])])];
      if (e.paragraphs.length > 1) e.warnings.push('같은 성취기준에 해설 문단이 둘 이상 있어 줄바꿈으로 이어 붙임');
      if (warn) e.warnings.push(warn);
      if (e.attachment !== attachment) e.attachment = 'mixed';
      byStandard.set(r.id, e);
    }
  };

  // 코드는 해설 제목 바로 위 영역 목록 안에서만 찾는다. 다른 영역의 같은 코드에 잘못 붙이지 않기 위해서다.
  // 같은 영역 목록에 같은 코드가 두 번 나오면(원문 오기) 해설도 목록 순서로 나온다고 보고 아직 해설이 없는 첫 항목에 붙인다.
  const resolveCode = (code, headIndex, block) => {
    const same = block.filter((r) => r.code === code);
    const hit = same.find((r) => !byStandard.has(r.id)) ?? same[0];
    return hit ? { row: hit } : null;
  };

  const expand = (leader, headIndex, block) => {
    const hits = [];
    const bad = [];
    const toks = leader.tokens;
    const span = (a, b) => rows.filter((r) => r.index >= a.index && r.index <= b.index && r.book === a.book);
    for (let t = 0; t < toks.length; t++) {
      const tok = toks[t];
      const a = resolveCode(tok.code, headIndex, block);
      const isRangeToNext = tok.joinNext === 'range' && toks[t + 1];
      if (!a) {
        bad.push(tok.code);
        // 시작 코드를 못 찾은 범위는 끝 코드에도 부분 연결하지 않는다.
        if (isRangeToNext) { bad.push(toks[t + 1].code); t++; }
        continue;
      }
      if (tok.rangeEnd) {
        const endCode = tok.code.replace(/\d{2}\]$/, `${tok.rangeEnd}]`);
        const b = resolveCode(endCode, headIndex, block);
        if (!b) { bad.push(endCode); hits.push(a.row); }
        else if (b.row.index < a.row.index) bad.push(tok.code, endCode); // 역순 범위는 연결하지 않고 보고한다
        else hits.push(...span(a.row, b.row));
      } else if (isRangeToNext) {
        const b = resolveCode(toks[t + 1].code, headIndex, block);
        if (!b) { bad.push(toks[t + 1].code); hits.push(a.row); }
        else if (b.row.index < a.row.index) bad.push(tok.code, toks[t + 1].code);
        else hits.push(...span(a.row, b.row));
        t++;
      } else hits.push(a.row);
      for (const n of tok.extra ?? []) {
        const extraCode = tok.code.replace(/\d{2}\]$/, `${n}]`);
        const e = resolveCode(extraCode, headIndex, block);
        if (e) hits.push(e.row);
        else bad.push(extraCode);
      }
    }
    return { hits: [...new Map(hits.map((r) => [r.id, r])).values()], bad };
  };

  for (let i = 0; i < paragraphs.length; i++) {
    const s = paragraphs[i].trim();
    if (!s) continue;

    if (H_EXPL.test(s)) {
      finish();
      mode = 'expl';
      note = { explHeadIndex: i, consHeadIndex: null, block: blockRows(i), explNone: false, explOrphans: [], consParagraphs: [], warnings: [] };
      continue;
    }
    if (H_CONS.test(s)) {
      if (!note) note = { explHeadIndex: null, consHeadIndex: i, block: blockRows(i), explNone: false, explOrphans: [], consParagraphs: [], warnings: [] };
      note.consHeadIndex = i;
      mode = 'cons';
      last = null;
      continue;
    }

    const br = BRACKET_ONLY.test(s) && !CODE_AT_START.test(`${s} `);
    let domainHead = isDomainHeading(s);
    if (domainHead && mode) {
      // 해설·고려 사항 안의 "(1) …" 문단은 제목처럼 보여도 뒤가 본문이면 본문으로 보존한다.
      let j = i + 1;
      while (j < paragraphs.length && !paragraphs[j].trim()) j++;
      if (!followedByList(j < paragraphs.length ? paragraphs[j].trim() : null, rowIndexes.has(j))) {
        domainHead = false;
        ambiguous.push({ index: i, text: s.slice(0, 40) });
        if (note) note.warnings.push(`번호로 시작하는 짧은 문단 "${s.slice(0, 20)}"을 제목이 아닌 본문으로 봄`);
        if (mode === 'expl') {
          // 어느 성취기준의 해설인지 알 수 없는 영역 단위 글이므로 앞 해설에 붙이지 않고 따로 보존한다.
          addOrphan(s);
          last = null;
          continue;
        }
      }
    } else if (mode && DOMAIN_HEADING.test(s) && !domainHead && !CODE_AT_START.test(s)) ambiguous.push({ index: i, text: s.slice(0, 40) });
    if (domainHead || SECTION_RESET.test(s) || br || /^나\.\s*성취기준/.test(s)) {
      if (mode) finish();
      blockStart = i;
      continue;
    }
    if (!mode) continue;

    if (mode === 'expl') {
      const leader = parseLeader(s);
      if (leader?.incomplete) {
        addOrphan(s);
        codeLike.push({ code: leader.badToken, paragraphIndex: i });
        last = null;
      } else if (leader) {
        const block = note.block;
        const par = withEquations(s);
        const { hits, bad } = expand(leader, note.explHeadIndex, block);
        for (const code of bad) orphans.push({ code, leader: leader.leader, paragraphIndex: i });
        if (hits.length) {
          const attachment = leader.tokens.some((t) => t.rangeEnd || t.joinNext === 'range') ? 'range' : leader.tokens.length > 1 || leader.tokens.some((t) => t.extra.length) ? 'list' : 'code';
          const warns = par.warning ?? null;
          attach(hits, par.text, leader.leader, attachment, warns);
          last = hits;
        } else {
          addOrphan(s);
          last = null;
        }
      } else if (codeLikeLead(s)) {
        // 코드처럼 보이지만 읽지 못한 문단은 앞 해설의 이어지는 문단으로 보지 않고 분리해 보존·보고한다.
        addOrphan(s);
        const lead = s.split(/\s/)[0];
        codeLike.push({ code: lead.slice(0, lead.lastIndexOf(']') + 1), paragraphIndex: i });
        last = null;
      } else if (NONE_MARK.test(s) && !last) {
        note.explNone = true;
      } else if (last) {
        const par = withEquations(s);
        for (const r of last) {
          const e = byStandard.get(r.id);
          e.paragraphs.push(par.text);
          // 이어지는 문단은 앞 문단과 같은 공유 대상을 갖는다(paragraphs 와 shares 를 1:1 로 맞춘다).
          e.shares.push({ leader: null, ids: e.shares[e.shares.length - 1].ids, continuation: true });
          e.warnings.push('코드로 시작하지 않는 이어지는 문단을 앞 해설에 붙임');
          if (par.warning) e.warnings.push(par.warning);
        }
      } else {
        addOrphan(s);
      }
    } else {
      const par = withEquations(s);
      note.consParagraphs.push({ text: par.text, warning: par.warning });
    }
  }
  finish();
  return { byStandard, notes, orphans, ambiguous, codeLike };
}

// ---- 내용 체계 표 ---------------------------------------------------------
const CATEGORY_KEYS = { 지식이해: 'knowledge', 과정기능: 'process', 가치태도: 'value' };
const norm = (s) => s.replace(/[\s⋅·･‧∙•\[\]]/g, '');
// 내용 칸 전체를 가리키는 총괄 머리(열 이름이 아님)
const GENERIC_HEAD = /^(내용요소|학년\(군\)별?내용요소|학년군별?내용요소|학년\(군\)|학년군|학교급)$/;
const collapse = (s) => s.replace(/\s+/g, ' ').trim();

// 칸 안의 글을 문단 순서로 모은다. 칸 안에 또 표나 글상자가 있으면 그 안의 문단도 이어 붙이고 nested 로 표시한다.
function cellTexts(cell) {
  const out = [];
  let nested = false;
  const walk = (p) => {
    out.push(p.text);
    for (const part of p.parts ?? []) {
      nested = true;
      if (part.table) for (const c of part.table.cells) c.paragraphs.forEach(walk);
      else walk(part.para);
    }
  };
  cell.paragraphs.forEach(walk);
  return { texts: out, nested };
}

function itemsOf(cell, notes) {
  const { texts, nested } = cellTexts(cell);
  if (nested) notes.add('칸 안에 표나 글상자가 있어 안의 문단을 이어 붙임');
  const items = [];
  for (const raw of texts) {
    const t = trimText(raw);
    if (!t) continue;
    const eq = renderEquations(t);
    if (eq.warning) notes.add(eq.warning);
    items.push(eq.text);
  }
  return items;
}

const labelOf = (cell, notes) => collapse(itemsOf(cell, notes).join(' '));

function rawCells(table, notes) {
  return table.cells.map((c) => ({ row: c.row, col: c.col, rowSpan: c.rowSpan, colSpan: c.colSpan, items: itemsOf(c, notes) }));
}

/**
 * 내용 체계 표 하나를 읽는다. 읽지 못하면 { ok: false, reason }.
 * 읽는 꼴: 0행 "핵심 아이디어"(왼쪽 칸)+아이디어 칸, 1행 "범주"+내용 칸 머리, 그 아래 학년(군) 머리 행들,
 * 그 아래 "지식·이해 / 과정·기능 / 가치·태도" 범주 행들(범주 칸이 여러 행에 걸치거나 소범주 칸이 있을 수 있다).
 */
export function parseContentTable(table) {
  const warnings = new Set();
  const origin = new Map();
  for (const c of table.cells) origin.set(`${c.row},${c.col}`, c);
  const at = (r, c) => origin.get(`${r},${c}`);

  const first = at(0, 0);
  if (!first || !norm(labelOf(first, warnings)).startsWith('핵심아이디어')) return { ok: false, reason: '첫 칸이 "핵심 아이디어"가 아님' };
  const ideaCell = table.cells.find((c) => c.row === 0 && c.col > 0);
  if (!ideaCell) return { ok: false, reason: '핵심 아이디어 내용 칸이 없음' };
  const catHead = at(1, 0);
  if (!catHead) return { ok: false, reason: '1행에 범주 머리 칸이 없음' };
  // 1행에서 범주 머리 칸 오른쪽에 처음 나오는 칸의 열이 내용 칸의 시작 열이다.
  // 그 칸이 "내용 요소"·"학년(군)별 내용 요소"·"학년군" 같은 총괄 머리일 수도, 열마다의 머리(영역 이름)일 수도 있다.
  const row1 = table.cells.filter((c) => c.row === 1 && c.col > 0).sort((a, b) => a.col - b.col);
  if (!row1.length) return { ok: false, reason: '1행에서 내용 칸의 머리를 찾지 못함' };
  const X = row1[0].col;

  let firstCatRow = null;
  for (let r = 2; r < table.rows; r++) {
    const c = at(r, 0);
    if (c && CATEGORY_KEYS[norm(labelOf(c, warnings))]) { firstCatRow = r; break; }
  }
  if (firstCatRow === null) return { ok: false, reason: '지식·이해, 과정·기능, 가치·태도 범주 행을 찾지 못함' };
  const leafCount = table.cols - X;
  if (leafCount < 1) return { ok: false, reason: '내용 요소 열이 없음' };

  // 학년(군) 머리: 열마다 머리 행에 걸친 칸의 글을 위에서 아래로 모은다.
  const columns = [];
  for (let c = X; c < table.cols; c++) {
    const label = [];
    const seen = new Set();
    for (let r = 1; r < firstCatRow; r++) {
      const cell = table.cells.find((k) => k.row <= r && r < k.row + k.rowSpan && k.col <= c && c < k.col + k.colSpan);
      if (!cell || seen.has(cell)) continue;
      seen.add(cell);
      const t = labelOf(cell, warnings);
      if (t && !GENERIC_HEAD.test(norm(t))) label.push(t);
    }
    columns.push({ index: c - X, label });
  }

  // 본문 칸이 격자를 빠짐없이, 겹치지 않게 덮는지 확인한다.
  const cover = new Map();
  for (const c of table.cells) {
    for (let r = c.row; r < c.row + c.rowSpan; r++) for (let k = c.col; k < c.col + c.colSpan; k++) {
      const key = `${r},${k}`;
      cover.set(key, (cover.get(key) ?? 0) + 1);
    }
  }
  let holes = 0;
  let overlaps = 0;
  for (let r = firstCatRow; r < table.rows; r++) for (let k = 0; k < table.cols; k++) {
    const n = cover.get(`${r},${k}`) ?? 0;
    if (n === 0) holes++;
    else if (n > 1) overlaps++;
  }
  if (holes) warnings.add(`본문 격자에 칸이 없는 자리 ${holes}곳`);
  if (overlaps) warnings.add(`본문 격자에서 칸이 겹치는 자리 ${overlaps}곳`);

  const categories = [];
  let current = null;
  for (let r = firstCatRow; r < table.rows; r++) {
    const cat = at(r, 0);
    if (cat && cat.col === 0) {
      const label = collapse(itemsOf(cat, warnings).join(''));
      const key = CATEGORY_KEYS[norm(label)] ?? null;
      if (!key) warnings.add(`알 수 없는 범주 이름 "${label}"`);
      current = { label, key, rows: [] };
      categories.push(current);
    }
    if (!current) continue;
    let subCategory = null;
    let subCategoryRowSpan = null;
    let subCategoryFromRow = null;
    const subs = table.cells.filter((c) => c.row === r && c.col >= 1 && c.col < X);
    if (subs.length) {
      subCategory = collapse(subs.map((c) => itemsOf(c, warnings).join(' ')).join(' '));
      subCategoryRowSpan = Math.max(...subs.map((c) => c.rowSpan));
      subCategoryFromRow = r;
    } else if (X > 1) {
      // 앞 행에서 시작해 이 행까지 걸친 소범주 칸이 있으면 어디서 시작했는지 남긴다.
      const catStart = current.rows.length ? current.rows[0].row : r;
      const above = table.cells.find((c) => c.col >= 1 && c.col < X && c.row >= catStart && c.row < r && r < c.row + c.rowSpan);
      if (above) subCategoryFromRow = above.row;
    }
    const cells = table.cells
      .filter((c) => c.row === r && c.col >= X)
      .sort((a, b) => a.col - b.col)
      .map((c) => ({
        fromColumn: c.col - X,
        colSpan: c.colSpan,
        rowSpan: c.rowSpan,
        merged: c.colSpan > 1 || c.rowSpan > 1,
        items: itemsOf(c, warnings),
      }));
    current.rows.push({ row: r, subCategory, subCategoryRowSpan, subCategoryFromRow, cells });
  }

  return {
    ok: true,
    value: {
      coreIdeas: itemsOf(ideaCell, warnings),
      columns,
      columnKind: columns.some((c) => c.label.some((t) => /학년|학교/.test(t))) ? 'grade-band' : 'other',
      gradeBandSplit: leafCount > 1 && columns.some((c) => c.label.some((t) => /학년|학교/.test(t))),
      hasMergedCells: categories.some((cat) => cat.rows.some((row) => row.cells.some((c) => c.merged))),
      categories,
      parseWarning: warnings.size ? [...warnings].join('; ') : null,
    },
  };
}

const looksLikeTitle = (s) => s.length > 0 && s.length <= 40 && !/[.。]$/.test(s) && !/^\[(그림|표)/.test(s);

/** 한 별책의 블록에서 내용 체계 표를 모은다. 읽은 표는 tables, 읽지 못한 표는 unread 에 담는다. */
export function extractContentSystem(blocks, book) {
  const tables = [];
  const unread = [];
  let chapterTitle = null;
  let bracketHeading = null;
  let lastShort = null;
  let prevText = null; // 표 바로 앞의 비어 있지 않은 본문 문단
  let inCS = false;
  const bookNo = book.book.match(/\d+/)[0];

  for (const b of blocks) {
    if (b.kind === 'p') {
      const s = b.text.trim();
      if (!s) continue;
      if (s === '1. 성격 및 목표') { chapterTitle = lastShort; bracketHeading = null; }
      const br = s.match(BRACKET_ONLY);
      if (br && !CODE_AT_START.test(`${s} `)) bracketHeading = s;
      else if (looksLikeTitle(s)) lastShort = s;
      if (/^가\.\s*내용\s*체계/.test(s)) inCS = true;
      else if (/^나\.\s*성취기준/.test(s) || /^3\.\s/.test(s)) inCS = false;
      prevText = s;
      continue;
    }
    const lead = b.cells[0] ? norm(b.cells[0].paragraphs.map((p) => p.text).join('')) : '';
    const isContent = lead.startsWith('핵심아이디어');
    // 내용 체계 구역 안의 표는 "핵심 아이디어"로 시작하지 않아도 읽지 못한 표로 남긴다(안내 상자 같은 1×1 표 제외).
    const isCandidate = isContent || (inCS && !(b.rows === 1 && b.cols === 1));
    if (!isCandidate) { prevText = null; continue; }

    const heading = prevText;
    const hm = heading && isDomainHeading(heading) ? heading.match(DOMAIN_HEADING) : null;
    const id = `b${bookNo}:cs${String(tables.length + unread.length + 1).padStart(4, '0')}`;
    const common = {
      id,
      book: book.book,
      chapterTitle,
      bracketHeading,
      heading: heading ?? null,
      areaNo: hm ? Number(hm[1]) : null,
      areaName: hm ? hm[2].trim() : null,
    };
    const res = isContent ? parseContentTable(b) : { ok: false, reason: '"핵심 아이디어"로 시작하지 않는 표(내용 체계와 다른 배치)' };
    if (res.ok) tables.push({ ...common, ...res.value });
    else {
      const w = new Set();
      unread.push({ ...common, rows: b.rows, cols: b.cols, reason: res.reason, cells: rawCells(b, w), parseWarning: w.size ? [...w].join('; ') : null });
    }
    prevText = null;
  }
  return { tables, unread };
}

// ---- 출력 형식 ---------------------------------------------------------------
export const COMMENTARY_PROVENANCE = {
  standardId: { kind: 'derived-from-structure', note: 'standards.json 의 id. 해설 문단 맨 앞의 성취기준 코드로, 같은 별책에서 해설 제목 바로 위 영역 목록의 성취기준에 연결했다.' },
  code: { kind: 'verbatim', note: 'standards.json 의 code 를 그대로 옮겼다.' },
  commentary: { kind: 'verbatim', note: '"(가) 성취기준 해설" 아래 해당 코드로 시작하는 HWP 문단 텍스트 그대로(앞뒤 공백만 제거, 코드 표기 포함). 코드로 시작하지 않는 이어지는 문단은 줄바꿈으로 이어 붙이고 parseWarning 에 적는다. 해설이 없으면 null. 문장을 만들어 채우지 않는다. 수식은 standards.json 과 같은 방식으로 처리한다.' },
  leader: { kind: 'verbatim', note: '해설 문단 맨 앞의 코드 표기 그대로(예: "[4과09-01∼02]"). 해설이 없으면 null.' },
  attachment: { kind: 'derived-from-structure', note: '해설을 성취기준에 붙인 방식. code: 코드 하나로 시작, list: 여러 코드를 나열, range: "∼" 또는 "~"로 이은 범위를 목록의 성취기준으로 펼침, mixed: 방식이 섞임. 해설이 없으면 null.' },
  sharedWithStandardIds: { kind: 'derived-from-structure', note: '해설 문단이 둘 이상의 성취기준에 걸린 경우 그 문단들의 대상 id 합집합(자기 자신 포함). 하나에만 붙은 문단만 있으면 빈 배열.' },
  paragraphShares: { kind: 'derived-from-structure', note: 'commentary 를 이룬 문단과 1:1 로 같은 순서(commentary 는 이 문단들을 줄바꿈으로 이은 것)이며, 문단마다 코드 표기(leader), 코드 없이 이어지는 문단이면 leader null·continuation true, 걸린 성취기준 id. 문단마다 대상이 다를 때 어느 문단이 누구와 공유되는지 여기서 본다. 해설이 없으면 빈 배열.' },
  source: { kind: 'derived-from-structure', note: 'book 은 별책 번호. 쪽 번호는 PDF 대조가 필요해 넣지 않았다.' },
  parseWarning: { kind: 'derived-from-structure', note: '추출기가 남긴 경고' },
};

export const NOTES_PROVENANCE = {
  id: { kind: 'derived-from-structure', note: '"b<별책 번호>:n<순번>". 원문에 없는 식별자.' },
  paragraphs: { kind: 'verbatim', note: '"성취기준 적용 시 고려 사항" 제목 아래 문단을 순서대로, HWP 문단 텍스트 그대로(앞뒤 공백만 제거).' },
  coversStandardIds: { kind: 'derived-from-structure', note: '이 고려 사항 바로 위 영역 목록에 있는 성취기준의 id. 고려 사항은 영역 단위 묶음이므로 영역의 모든 성취기준에 걸린다.' },
  domain: { kind: 'derived-from-structure', note: '덮는 성취기준의 domain(standards.json)을 옮겼다.' },
  explanationNone: { kind: 'derived-from-structure', note: '해설 자리에 "없음" 표시만 있는 영역이면 true.' },
  explanationOrphans: { kind: 'verbatim', note: '해설 자리에 있지만 코드로 시작하지 않고 앞에 붙일 해설도 없는 문단. 그대로 보존한다.' },
};

export const CONTENT_PROVENANCE = {
  id: { kind: 'derived-from-structure', note: '"b<별책 번호>:cs<순번>". 원문에 없는 식별자.' },
  heading: { kind: 'verbatim', note: '표 바로 앞의 문단 글 그대로. 영역 소제목이 없으면 "가. 내용 체계" 같은 상위 제목이나 null.' },
  areaNo: { kind: 'derived-from-structure', note: 'heading 이 "(n) 이름" 꼴일 때 n.' },
  areaName: { kind: 'derived-from-structure', note: 'heading 이 "(n) 이름" 꼴일 때 이름. 아니면 null(영역 이름을 추측하지 않는다).' },
  chapterTitle: { kind: 'derived-from-structure', note: '"1. 성격 및 목표" 앞의 짧은 제목 문단(고등학교 과목 구분용). standards.json 의 course 추정과 같은 단서.' },
  bracketHeading: { kind: 'derived-from-structure', note: '표 앞에서 가장 가까운 "[…]" 소제목.' },
  coreIdeas: { kind: 'verbatim', note: '"핵심 아이디어" 칸의 문단 그대로(머리 기호 "⋅" 포함, 앞뒤 공백만 제거).' },
  columns: { kind: 'verbatim', note: '내용 칸 열의 머리 글(학교급·학년군 또는 영역 이름) 위에서 아래 순서. "내용 요소"·"학년군" 같은 총괄 머리는 뺀다. 원문에서 칸이 합쳐져 있으면 그 칸이 걸친 모든 열에 같은 머리 글이 붙는다. 머리 글이 없으면 label 이 빈 배열.' },
  columnKind: { kind: 'derived-from-structure', note: 'grade-band: 내용 칸의 열 머리가 학교급·학년(군)이다. other: 열 머리가 영역 이름 등 다른 것이거나 머리 글이 없다(고등학교 과목 표 등).' },
  gradeBandSplit: { kind: 'derived-from-structure', note: '내용 칸이 학년(군) 열 둘 이상으로 나뉘어 있으면 true. false 면 학년(군)별로 나뉘지 않은 표(고등학교 과목 등).' },
  hasMergedCells: { kind: 'derived-from-structure', note: '내용 요소 칸 중 둘 이상의 열 또는 행에 걸친 칸이 있으면 true. 합쳐진 칸은 각 칸의 merged/colSpan/rowSpan 으로 표시한다.' },
  categories: { kind: 'verbatim', note: 'label 은 범주 칸의 글(줄바꿈·연속 공백은 한 칸으로), key 는 label 에서 정한 knowledge/process/value(모르는 이름이면 null). rows[].subCategory 는 소범주 칸의 글(칸이 시작하는 행에만 나오고, 없으면 null). subCategoryRowSpan 은 그 칸이 걸친 행 수, subCategoryFromRow 는 소범주 칸이 시작한 행(앞 행에서 이어진 행은 subCategory 가 null 이고 이 값으로 어느 소범주에 속하는지 알 수 있다). cells[].items 는 칸의 문단 그대로(앞뒤 공백만 제거, 원문의 "-" 표시 포함). 칸이 다음 행까지 걸친 경우 걸친 행에는 칸이 나오지 않는다.' },
  parseWarning: { kind: 'derived-from-structure', note: '추출기가 남긴 경고' },
};

const provObj = (p) => ({
  fieldProvenance: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.kind])),
  fieldProvenanceNotes: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.note])),
});

const sourceHeader = (sources) => ({
  notice: '교육부 고시 제2022-33호',
  noticeDate: '2022-12-22',
  copyrightBasis: COPYRIGHT_BASIS,
  files: sources.books.flatMap((b) => b.files.filter((f) => f.format === 'hwp').map((f) => ({ book: b.book, subject: b.subject, format: f.format, url: f.url, retrievedAt: f.retrievedAt, sha256: f.sha256 }))),
});

// ---- 본체 ----------------------------------------------------------------------
export function run({ rawDir, sources, standardsDoc, existingReport }) {
  const standards = standardsDoc.standards;
  const byId = new Map(standards.map((s) => [s.id, s]));
  const commentaryRows = [];
  const applicationNotes = [];
  const contentTables = [];
  const unreadTables = [];
  const bookReports = [];
  const orphanCodes = [];
  const unreadBooks = [];

  for (const book of sources.books) {
    const hwp = book.files.find((x) => x.format === 'hwp');
    const buf = loadVerified(rawDir, hwp);
    const paragraphs = hwpParagraphs(buf);
    const blocks = hwpBlocks(buf);
    const bookNo = book.book.match(/\d+/)[0];

    // 성취기준 목록을 다시 세어 standards.json 과 같은지 확인한다(어긋나면 중단).
    const occurrence = new Map();
    const rows = extractBook(paragraphs, { ...book }).map((r) => {
      const n = (occurrence.get(r.code) ?? 0) + 1;
      occurrence.set(r.code, n);
      return { ...r, id: `b${bookNo}:${r.code}${n > 1 ? `#${n}` : ''}` };
    });
    const mine = standards.filter((s) => s.source.book === book.book).map((s) => s.id);
    const recount = rows.map((r) => r.id);
    if (mine.length !== recount.length || mine.some((id, i) => id !== recount[i])) {
      throw new Error(`${book.book}: 원문에서 다시 센 성취기준이 standards.json 과 다릅니다(${recount.length}개 대 ${mine.length}개). extract-standards.mjs 를 먼저 실행하세요.`);
    }

    const cm = extractBookCommentary(paragraphs, rows);
    for (const o of cm.orphans) orphanCodes.push({ book: book.book, code: o.code });
    for (const o of cm.codeLike) orphanCodes.push({ book: book.book, code: o.code, note: '코드 표기를 읽지 못한 해설 문단(원문 오기로 보임). 문단은 applicationNotes 의 explanationOrphans 에 그대로 있다' });

    let withC = 0;
    const byCourse = {};
    for (const r of rows) {
      const std = byId.get(r.id);
      const e = cm.byStandard.get(r.id);
      const course = std.course ?? '(과목 없음)';
      byCourse[course] ??= { with: 0, without: 0 };
      if (e) { withC++; byCourse[course].with++; } else byCourse[course].without++;
      commentaryRows.push({
        standardId: r.id,
        code: std.code,
        commentary: e ? e.paragraphs.join('\n') : null,
        leader: e ? e.leaders[0] : null,
        attachment: e ? e.attachment : null,
        sharedWithStandardIds: e ? e.sharedWith : [],
        paragraphShares: e ? e.shares.map((x) => ({ leader: x.leader, continuation: x.continuation, standardIds: x.ids })) : [],
        source: { book: book.book },
        parseWarning: e && e.warnings.length ? [...new Set(e.warnings)].join('; ') : null,
      });
    }

    let noteSeq = 0;
    for (const n of cm.notes) {
      if (!n.consParagraphs.length && !n.explNone && !n.explOrphans.length) continue;
      const cover = n.block;
      const first = cover[0] ? byId.get(cover[0].id) : null;
      noteSeq++;
      const warns = [...new Set(n.consParagraphs.map((p) => p.warning).filter(Boolean))];
      warns.push(...n.warnings);
      if (!cover.length) warns.push('이 고려 사항 위에 성취기준 목록을 찾지 못함');
      applicationNotes.push({
        id: `b${bookNo}:n${String(noteSeq).padStart(4, '0')}`,
        book: book.book,
        subject: first?.subject ?? null,
        course: first?.course ?? null,
        schoolLevel: first?.schoolLevel ?? null,
        gradeBand: first?.gradeBand ?? null,
        domain: first?.domain ?? null,
        coversStandardIds: cover.map((r) => r.id),
        paragraphs: n.consParagraphs.map((p) => p.text),
        explanationNone: n.explNone,
        explanationOrphans: n.explOrphans,
        source: { book: book.book },
        parseWarning: warns.length ? warns.join('; ') : null,
      });
    }

    const cs = extractContentSystem(blocks, book);
    contentTables.push(...cs.tables);
    unreadTables.push(...cs.unread);
    if (!cs.tables.length) unreadBooks.push(book.book);

    bookReports.push({
      book: book.book,
      subject: book.subject,
      standards: rows.length,
      withCommentary: withC,
      withoutCommentary: rows.length - withC,
      byCourse,
      commentaryParagraphsWithoutCode: cm.notes.reduce((a, n) => a + n.explOrphans.length, 0),
      explanationNoneMarkers: cm.notes.filter((n) => n.explNone).length,
      applicationNotes: noteSeq,
      applicationNotesWithConsiderations: cm.notes.filter((n) => n.consParagraphs.length).length,
      ambiguousHeadings: cm.ambiguous,
      contentTablesRead: cs.tables.length,
      contentTablesUnread: cs.unread.map((u) => ({
        id: u.id,
        heading: u.heading,
        areaName: u.areaName,
        reason: u.reason,
      })),
    });
  }

  const header = sourceHeader(sources);
  const commentary = {
    schemaVersion: 1,
    source: header,
    ...provObj(COMMENTARY_PROVENANCE),
    commentaries: commentaryRows,
    applicationNotes,
    applicationNotesProvenance: provObj(NOTES_PROVENANCE),
  };
  const contentSystem = {
    schemaVersion: 1,
    source: header,
    ...provObj(CONTENT_PROVENANCE),
    tables: contentTables,
    unreadTables,
  };
  const totals = {
    standards: commentaryRows.length,
    withCommentary: commentaryRows.filter((r) => r.commentary !== null).length,
    withoutCommentary: commentaryRows.filter((r) => r.commentary === null).length,
    applicationNotes: applicationNotes.length,
    contentTablesRead: contentTables.length,
    contentTablesUnread: unreadTables.length,
    commentaryCodesWithoutStandard: orphanCodes.length,
  };
  const report = {
    ...(existingReport ?? {}),
    commentary: {
      generatedBy: 'scripts/kr2022/extract-commentary.mjs',
      books: bookReports,
      unlinkedCommentaryCodes: orphanCodes,
      booksWithoutReadableContentTable: unreadBooks,
      totals,
    },
  };
  return { commentary, contentSystem, report, totals };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const sources = JSON.parse(readFileSync(args.sources, 'utf8'));
  const standardsDoc = JSON.parse(readFileSync(args.standards, 'utf8'));
  const reportPath = join(args.outDir, 'extraction-report.json');
  const existingReport = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : null;
  if (existingReport) delete existingReport.commentary;
  const out = run({ rawDir: args.rawDir, sources, standardsDoc, existingReport });
  mkdirSync(args.outDir, { recursive: true });
  writeFileSync(join(args.outDir, 'commentary.json'), JSON.stringify(out.commentary, null, 2) + '\n');
  writeFileSync(join(args.outDir, 'content-system.json'), JSON.stringify(out.contentSystem, null, 2) + '\n');
  if (!args.noReport) writeFileSync(reportPath, JSON.stringify(out.report, null, 2) + '\n');
  console.log(JSON.stringify(out.totals));
}

// 경로의 공백·한글은 import.meta.url 에서 퍼센트 인코딩되므로 문자열 비교 대신 URL 로 맞춘다.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) main();
