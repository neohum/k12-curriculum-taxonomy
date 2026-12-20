import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, existsSync, cpSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  parseLeader, codeLikeLead, isDomainHeading, extractBookCommentary, parseContentTable, extractContentSystem, run,
} from '../scripts/kr2022/extract-commentary.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.resolve(__dirname, '../data/kr-2022');
const readJson = (f) => JSON.parse(readFileSync(path.join(DIR, f), 'utf8'));
const standardsDoc = readJson('standards.json');
const sources = readJson('sources.json');
const commentary = readJson('commentary.json');
const contentSystem = readJson('content-system.json');
const report = readJson('extraction-report.json');
const stdById = new Map(standardsDoc.standards.map((s) => [s.id, s]));
const comById = new Map(commentary.commentaries.map((c) => [c.standardId, c]));

// ---- 아래 단위 시험은 직접 지어낸 입력만 쓴다 -------------------------------------------------

test('parseLeader: 코드 표기의 여러 꼴을 읽는다', () => {
  const one = parseLeader('[4사01-01]은 어떤 문장이다.');
  assert.equal(one.leader, '[4사01-01]');
  assert.deepEqual(one.tokens.map((t) => t.code), ['[4사01-01]']);

  const list = parseLeader('[9기가03-03], [9기가03-04] 이 성취기준은 …');
  assert.deepEqual(list.tokens.map((t) => [t.code, t.joinNext]), [['[9기가03-03]', 'list'], ['[9기가03-04]', null]]);

  const adjacent = parseLeader('[9보04-04][9보04-05] 응급처치는 …');
  assert.equal(adjacent.tokens.length, 2);

  const range = parseLeader('[12로봇02-01]~[12로봇02-06] 이 성취기준은 …');
  assert.deepEqual(range.tokens.map((t) => t.joinNext), ['range', null]);

  const suffix = parseLeader('[4과09-01∼02] 자석과 …');
  assert.equal(suffix.tokens[0].code, '[4과09-01]');
  assert.equal(suffix.tokens[0].rangeEnd, '02');

  const deep = parseLeader('[10통과1-03-01∼02] 지구시스템을 …');
  assert.equal(deep.tokens[0].code, '[10통과1-03-01]');
  assert.equal(deep.tokens[0].rangeEnd, '02');

  const comma = parseLeader('[9체02-01, 04, 07]은 기술형 …');
  assert.deepEqual(comma.tokens[0].extra, ['04', '07']);
  const slash = parseLeader('[12일어05-01/02/03/04] 이 성취기준에 …');
  assert.deepEqual(slash.tokens[0].extra, ['02', '03', '04']);

  const typo = parseLeader('[[9환01-01] 지역의 숲 …');
  assert.deepEqual(typo.tokens.map((t) => t.code), ['[9환01-01]']);

  const dash = parseLeader('[4사01–01]은 …');
  assert.equal(dash.tokens[0].code, '[4사01-01]');
});

test('parseLeader: 공백으로만 이어진 두 번째 코드는 문장의 일부로 본다, 코드가 아닌 괄호는 읽지 않는다', () => {
  const sentence = parseLeader('[9보02-01] [9보01-04]에서 학습한 생활기술을 적용한다.');
  assert.deepEqual(sentence.tokens.map((t) => t.code), ['[9보02-01]']);
  assert.equal(parseLeader('[그림 1] 제목'), null);
  assert.equal(parseLeader('이 영역에서는 …'), null);
  assert.equal(parseLeader('[9사(일사]11-01]에서는 국제 사회에서'), null);
});

test('isDomainHeading: 긴 문장이나 마침표로 끝나는 "(1) …"은 제목이 아니다', () => {
  assert.equal(isDomainHeading('(1) 우리가 사는 곳'), true);
  assert.equal(isDomainHeading('(1) 이것은 해설 안에서 번호를 붙인 아주 긴 문장으로 영역 이름이 될 수 없는 길이를 훨씬 넘기고 마침표로 끝난다.'), false);
  assert.equal(isDomainHeading('(1) 짧아도 문장이면 끝난다.'), false);
});

const fakeRows = (codes) => codes.map((code, i) => ({ code, index: 10 + i, id: `b9:${code}`, book: '별책 9' }));

test('extractBookCommentary: 해설은 코드로 연결하고 없는 성취기준은 비워 둔다', () => {
  const P = [];
  P[0] = '(1) 가짜 영역';
  P[1] = '[9가01-01] 첫째 문장이다.';
  P[2] = '[9가01-02] 둘째 문장이다.';
  P[3] = '[9가01-03] 셋째 문장이다.';
  P[4] = '(가) 성취기준 해설';
  P[5] = '[9가01-01]은 첫째에 대한 해설이다. ';
  P[6] = '[9가01-02∼03] 둘째와 셋째에 대한 해설이다.';
  P[7] = '(나) 성취기준 적용 시 고려 사항';
  P[8] = '고려 사항 한 줄이다.';
  P[9] = '(2) 다음 영역';
  P[10] = '[9가02-01] 다음 영역 문장이다.';
  const rows = [1, 2, 3].map((n, i) => ({ code: `[9가01-0${n}]`, index: 1 + i, id: `b9:[9가01-0${n}]`, book: '별책 9' }));
  const next = { code: '[9가02-01]', index: 10, id: 'b9:[9가02-01]', book: '별책 9' };
  const r = extractBookCommentary(P, [...rows, next]);
  assert.equal(r.byStandard.get('b9:[9가01-01]').paragraphs[0], '[9가01-01]은 첫째에 대한 해설이다.');
  assert.deepEqual(r.byStandard.get('b9:[9가01-02]').sharedWith, ['b9:[9가01-02]', 'b9:[9가01-03]']);
  assert.equal(r.byStandard.get('b9:[9가01-03]').attachment, 'range');
  assert.equal(r.notes.length, 1);
  assert.deepEqual(r.notes[0].consParagraphs.map((p) => p.text), ['고려 사항 한 줄이다.']);
  assert.deepEqual(r.notes[0].block.map((x) => x.id), rows.map((x) => x.id));
});

test('extractBookCommentary: 해설이 없으면 채우지 않고, 영역 목록에 없는 코드는 조용히 붙이지 않는다', () => {
  const P = [
    '(1) 첫 영역', '[9가01-01] 문장이다.', '(가) 성취기준 해설', '없음', '(나) 성취기준 적용 시 고려 사항', '고려 한 줄.',
    '(2) 둘째 영역', '[9가02-01] 문장이다.', '(가) 성취기준 해설', '[9가01-01] 엉뚱한 영역의 코드를 단 해설이다.',
  ];
  const rows = [
    { code: '[9가01-01]', index: 1, id: 'b9:[9가01-01]', book: '별책 9' },
    { code: '[9가02-01]', index: 7, id: 'b9:[9가02-01]', book: '별책 9' },
  ];
  const r = extractBookCommentary(P, rows);
  assert.equal(r.byStandard.size, 0, '어느 성취기준에도 해설을 만들어 붙이면 안 된다');
  assert.equal(r.notes[0].explNone, true);
  assert.deepEqual(r.orphans.map((o) => o.code), ['[9가01-01]']);
  assert.equal(r.notes[1].explOrphans.length, 1, '붙이지 못한 문단은 그대로 보존한다');
});

test('extractBookCommentary: 같은 영역 목록에 같은 코드가 두 번이면 해설을 목록 순서로 붙인다', () => {
  const P = ['(1) 영역', '[9가01-01] 첫째.', '[9가01-01] 둘째.', '(가) 성취기준 해설', '[9가01-01] 첫 번째 해설.', '[9가01-01] 두 번째 해설.'];
  const rows = [
    { code: '[9가01-01]', index: 1, id: 'b9:[9가01-01]', book: '별책 9' },
    { code: '[9가01-01]', index: 2, id: 'b9:[9가01-01]#2', book: '별책 9' },
  ];
  const r = extractBookCommentary(P, rows);
  assert.equal(r.byStandard.get('b9:[9가01-01]').paragraphs[0], '[9가01-01] 첫 번째 해설.');
  assert.equal(r.byStandard.get('b9:[9가01-01]#2').paragraphs[0], '[9가01-01] 두 번째 해설.');
});

const cell = (row, col, rowSpan, colSpan, ...texts) => ({ row, col, rowSpan, colSpan, paragraphs: texts.map((text) => ({ text, parts: [] })) });

test('parseContentTable: 합쳐진 칸과 학년군 머리를 그대로 읽는다', () => {
  const t = {
    rows: 6, cols: 5,
    cells: [
      cell(0, 0, 1, 2, '핵심', '아이디어'), cell(0, 2, 1, 3, '⋅가짜 아이디어 하나'),
      cell(1, 0, 3, 2, '범주'), cell(1, 2, 1, 3, '내용 요소'),
      cell(2, 2, 1, 2, '초등학교'), cell(2, 4, 1, 1, '중학교'),
      cell(3, 2, 1, 1, '3~4학년'), cell(3, 3, 1, 1, '5~6학년'), cell(3, 4, 1, 1, '1~3학년'),
      cell(4, 0, 1, 1, '지식⋅', '이해'), cell(4, 1, 1, 1, '소범주', '하나'),
      cell(4, 2, 1, 1, '-'), cell(4, 3, 1, 1, '⋅가짜 내용 A'), cell(4, 4, 1, 1, '⋅가짜 내용 B', '⋅가짜 내용 C'),
      cell(5, 0, 1, 2, '과정⋅기능'), cell(5, 2, 1, 2, '⋅합쳐진 칸'), cell(5, 4, 1, 1, '⋅중등 칸'),
    ],
  };
  const res = parseContentTable(t);
  assert.equal(res.ok, true);
  const v = res.value;
  assert.deepEqual(v.coreIdeas, ['⋅가짜 아이디어 하나']);
  assert.deepEqual(v.columns.map((c) => c.label), [['초등학교', '3~4학년'], ['초등학교', '5~6학년'], ['중학교', '1~3학년']]);
  assert.equal(v.gradeBandSplit, true);
  assert.equal(v.hasMergedCells, true);
  assert.deepEqual(v.categories.map((c) => [c.label, c.key]), [['지식⋅이해', 'knowledge'], ['과정⋅기능', 'process']]);
  assert.equal(v.categories[0].rows[0].subCategory, '소범주 하나');
  assert.deepEqual(v.categories[0].rows[0].cells[0].items, ['-'], '원문의 "-" 표시도 그대로 둔다');
  const merged = v.categories[1].rows[0].cells[0];
  assert.deepEqual([merged.fromColumn, merged.colSpan, merged.merged], [0, 2, true]);
  assert.equal(v.parseWarning, null);
});

test('parseContentTable: 학년군으로 나뉘지 않은 표는 그렇다고 표시한다, 읽지 못하는 표는 이유를 돌려준다', () => {
  const t = {
    rows: 5, cols: 2,
    cells: [
      cell(0, 0, 1, 1, '핵심 아이디어'), cell(0, 1, 1, 1, '• 가짜 아이디어'),
      cell(1, 0, 1, 1, '구분', '범주'), cell(1, 1, 1, 1, '내용 요소'),
      cell(2, 0, 1, 1, '지식･이해'), cell(2, 1, 1, 1, '• 내용 하나'),
      cell(3, 0, 1, 1, '과정･기능'), cell(3, 1, 1, 1, '• 과정 하나'),
      cell(4, 0, 1, 1, '가치･태도'), cell(4, 1, 1, 1, '• 태도 하나'),
    ],
  };
  const res = parseContentTable(t);
  assert.equal(res.ok, true);
  assert.equal(res.value.gradeBandSplit, false);
  assert.equal(res.value.columnKind, 'other');
  assert.deepEqual(res.value.columns.map((c) => c.label), [[]]);
  assert.equal(res.value.categories.length, 3);

  const bad = parseContentTable({ rows: 1, cols: 1, cells: [cell(0, 0, 1, 1, '다른 표')] });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /핵심 아이디어/);
});

test('extractContentSystem: 읽지 못한 표는 칸 그대로 unread 에 남고, 영역 이름은 추측하지 않는다', () => {
  const good = {
    kind: 'table', rows: 5, cols: 2,
    cells: [
      cell(0, 0, 1, 1, '핵심 아이디어'), cell(0, 1, 1, 1, '• 가짜 아이디어'),
      cell(1, 0, 1, 1, '범주'), cell(1, 1, 1, 1, '내용 요소'),
      cell(2, 0, 1, 1, '지식·이해'), cell(2, 1, 1, 1, '• 내용'),
      cell(3, 0, 1, 1, '과정·기능'), cell(3, 1, 1, 1, '• 과정'),
      cell(4, 0, 1, 1, '가치·태도'), cell(4, 1, 1, 1, '• 태도'),
    ],
  };
  const odd = { kind: 'table', rows: 2, cols: 2, cells: [cell(0, 0, 1, 1, '영역'), cell(0, 1, 1, 1, '다른 배치'), cell(1, 0, 1, 1, 'a'), cell(1, 1, 1, 1, 'b')] };
  const blocks = [
    { kind: 'p', text: '가. 내용 체계' }, { kind: 'p', text: '(1) 가짜 영역' }, good,
    { kind: 'p', text: '(2) 둘째 영역' }, odd,
    { kind: 'p', text: '나. 성취기준' },
    { kind: 'table', rows: 1, cols: 1, cells: [cell(0, 0, 1, 1, '※ 성취기준 밖 안내 상자')] },
  ];
  const r = extractContentSystem(blocks, { book: '별책 99' });
  assert.equal(r.tables.length, 1);
  assert.equal(r.tables[0].areaName, '가짜 영역');
  assert.equal(r.unread.length, 1);
  assert.equal(r.unread[0].areaName, '둘째 영역');
  assert.match(r.unread[0].reason, /핵심 아이디어/);
  assert.equal(r.unread[0].cells.length, 4);
});

// ---- 커밋된 산출물 --------------------------------------------------------------------------

test('AC-1: 해설이 가리키는 코드는 모두 standards.json 에 있다', () => {
  for (const c of commentary.commentaries) {
    const s = stdById.get(c.standardId);
    assert.ok(s, `standards.json 에 없는 id: ${c.standardId}`);
    assert.equal(c.code, s.code);
    assert.equal(c.source.book, s.source.book);
    for (const id of c.sharedWithStandardIds) assert.ok(stdById.has(id), `공유 대상 id 가 없음: ${id}`);
  }
  for (const n of commentary.applicationNotes) {
    assert.ok(n.coversStandardIds.length > 0, `${n.id}: 덮는 성취기준이 없음`);
    for (const id of n.coversStandardIds) assert.ok(stdById.has(id), `고려 사항이 가리키는 id 가 없음: ${id}`);
  }
});

test('AC-1: 해설에만 나오는 오기 코드는 버리지 않고 보고서에 적는다', () => {
  const unlinked = report.commentary.unlinkedCommentaryCodes.map((x) => `${x.book} ${x.code}`);
  for (const expected of ['별책 21 [12스경02-03]', '별책 7 [12동역-01-01]', '별책 7 [12동역-01-02]', '별책 9 [10과탐02-01-03]', '별책 7 [9사(일사]11-01]']) {
    assert.ok(unlinked.includes(expected), `보고서에 ${expected} 가 없다`);
  }
  // 코드 표기를 읽지 못한 문단은 글이 그대로 보존된다
  const kept = commentary.applicationNotes.flatMap((n) => n.explanationOrphans);
  assert.ok(kept.some((t) => t.startsWith('[9사(일사]11-01]에서는')));
  // 원문이 두 번째 성취기준을 [12스경02-03]이라 불러서 연결하지 못한 해설은 연결하지 않았고 해당 성취기준은 비어 있다
  assert.equal(comById.get('b21:[12스경02-02]#2').commentary, null);
});

test('AC-2: 성취기준마다 정확히 한 줄이 있고, 해설이 없으면 null 이다(채우지 않는다)', () => {
  assert.equal(commentary.commentaries.length, standardsDoc.standards.length);
  assert.deepEqual(commentary.commentaries.map((c) => c.standardId), standardsDoc.standards.map((s) => s.id));
  let without = 0;
  for (const c of commentary.commentaries) {
    if (c.commentary === null) {
      without++;
      assert.deepEqual([c.leader, c.attachment, c.sharedWithStandardIds, c.paragraphShares, c.parseWarning], [null, null, [], [], null]);
    } else {
      assert.ok(c.commentary.length > 0 && c.commentary === c.commentary.trim());
      assert.ok(c.paragraphShares.length > 0 && c.paragraphShares[0].continuation === false && c.paragraphShares[0].leader === c.leader, `${c.standardId}: paragraphShares 가 문단과 맞지 않음`);
      assert.ok(c.commentary.startsWith(c.leader), `${c.standardId}: 해설이 원문 코드 표기로 시작하지 않음`);
    }
  }
  assert.ok(without > 0);
  // 해설이 없는 대표 사례
  assert.equal(comById.get('b8:[2수01-01]').commentary, null);
});

test('AC-2: 보고서의 과목(별책)별 있음/없음 수가 산출물과 맞는다', () => {
  let total = 0;
  for (const b of report.commentary.books) {
    const rows = commentary.commentaries.filter((c) => c.source.book === b.book);
    const withC = rows.filter((c) => c.commentary !== null).length;
    assert.equal(b.standards, rows.length, b.book);
    assert.equal(b.withCommentary, withC, b.book);
    assert.equal(b.withoutCommentary, rows.length - withC, b.book);
    assert.equal(Object.values(b.byCourse).reduce((a, x) => a + x.with + x.without, 0), rows.length, b.book);
    total += rows.length;
  }
  assert.equal(total, standardsDoc.standards.length);
  assert.deepEqual(
    [report.commentary.totals.withCommentary, report.commentary.totals.withoutCommentary],
    [2545, 1751],
  );
});

test('AC-3: 내용 체계 표는 읽었거나, 읽지 못한 이유와 함께 칸 그대로 남아 있다', () => {
  assert.equal(report.commentary.totals.contentTablesRead, contentSystem.tables.length);
  assert.equal(report.commentary.totals.contentTablesUnread, contentSystem.unreadTables.length);
  const reported = report.commentary.books.reduce((a, b) => a + b.contentTablesUnread.length, 0);
  assert.equal(reported, contentSystem.unreadTables.length, '보고서에 빠진 못 읽은 표가 있다');
  for (const u of contentSystem.unreadTables) {
    assert.ok(u.reason && u.cells.length > 0, u.id);
  }
  assert.deepEqual(contentSystem.unreadTables.map((u) => u.book), ['별책 15', '별책 15', '별책 15']);
  assert.deepEqual(report.commentary.booksWithoutReadableContentTable, ['별책 15']);
  // 읽은 표는 모두 세 범주를 갖고, 합쳐진 칸과 학년군으로 나뉘지 않은 표가 표시되어 있다
  for (const t of contentSystem.tables) {
    assert.deepEqual(t.categories.map((c) => c.key), ['knowledge', 'process', 'value'], t.id);
  }
  assert.ok(contentSystem.tables.some((t) => t.hasMergedCells));
  assert.ok(contentSystem.tables.some((t) => t.gradeBandSplit === false));
  assert.ok(contentSystem.tables.some((t) => t.areaName === null), '영역 이름을 찾지 못한 표는 이름을 추측하지 않고 null 로 둔다');
});

test('AC-5: 대표 성취기준의 해설 유무와 글자 수', () => {
  const expected = {
    'b7:[6사05-01]': 129,
    'b5:[6국04-03]': 249,
    'b14:[9영02-03]': 220,
    'b9:[10통과2-02-05]': 120,
  };
  for (const [id, chars] of Object.entries(expected)) {
    const c = comById.get(id);
    assert.ok(c, id);
    assert.notEqual(c.commentary, null, `${id} 에 해설이 있어야 한다`);
    assert.equal([...c.commentary].length, chars, `${id} 해설 글자 수`);
    assert.equal(c.attachment, 'code');
  }
});

test('AC-5: 초등 5~6학년 사회 「달라지는 시대, 변화하는 생활 모습」 영역이 속한 내용 체계 표의 범주 수', () => {
  // 영역 이름과 한국사 표의 연결은 원문에 이름으로 적혀 있지 않다. 성취기준 [6사05-01]의 영역이 이 이름이고,
  // 그 성취기준이 가리키는 내용 요소(5~6학년 칸)가 들어 있는 별책 7 표를 찾는다.
  const std = stdById.get('b7:[6사05-01]');
  assert.equal(std.domain, '달라지는 시대, 변화하는 생활 모습');
  assert.equal(std.gradeBand, '초등학교 5~6학년');
  const note = commentary.applicationNotes.find((n) => n.coversStandardIds.includes('b7:[6사05-01]'));
  assert.equal(note.domain, std.domain);
  assert.equal(note.paragraphs.length, 4);

  const element = '⋅유교 문화가 조선 시대 사람들의 생각과 생활에 미친 영향';
  const hits = contentSystem.tables.filter((t) => t.book === '별책 7' && t.categories.some((c) => c.rows.some((r) => r.cells.some((k) => {
    const labels = t.columns.slice(k.fromColumn, k.fromColumn + k.colSpan).map((col) => col.label.join('/'));
    return labels.includes('초등학교/5~6학년') && k.items.includes(element);
  }))));
  assert.equal(hits.length, 1);
  const t = hits[0];
  assert.equal(t.areaName, '한국사');
  assert.equal(t.categories.length, 3);
  assert.deepEqual(t.categories.map((c) => c.rows.length), [7, 1, 1]);
  assert.equal(t.hasMergedCells, true);
});

test('Codex-1: 해설·고려 사항 안의 짧은 번호 문단은 영역 제목이 아니라 본문으로 보존한다', () => {
  const P = [
    '(1) 첫 영역', '[9가01-01] 문장이다.', '[9가01-02] 둘째 문장이다.',
    '(가) 성취기준 해설', '[9가01-01]은 해설이다.', '(1) 짧은 번호 항목', '[9가01-02]는 번호 항목 뒤의 해설이다.',
    '(나) 성취기준 적용 시 고려 사항', '(1) 첫째 고려', '(2) 둘째 고려', '마지막 고려 문단이다.',
    '(2) 다음 영역', '[9가02-01] 다음 영역 문장이다.',
  ];
  const rows = [
    { code: '[9가01-01]', index: 1, id: 'b9:[9가01-01]', book: '별책 9' },
    { code: '[9가01-02]', index: 2, id: 'b9:[9가01-02]', book: '별책 9' },
    { code: '[9가02-01]', index: 12, id: 'b9:[9가02-01]', book: '별책 9' },
  ];
  const r = extractBookCommentary(P, rows);
  assert.ok(r.byStandard.has('b9:[9가01-02]'), '번호 항목 뒤의 해설이 누락됨');
  assert.ok(r.byStandard.get('b9:[9가01-01]').paragraphs.some((t) => t.includes('해설이다')));
  assert.deepEqual(r.byStandard.get('b9:[9가01-01]').paragraphs, ['[9가01-01]은 해설이다.'], '번호 문단을 앞 해설에 붙이지 않는다');
  assert.deepEqual(r.notes[0].explOrphans, ['(1) 짧은 번호 항목'], '번호 항목 문단이 따로 보존되어야 함');
  assert.match(r.notes[0].warnings.join(), /제목이 아닌 본문/);
  assert.deepEqual(r.notes[0].consParagraphs.map((p) => p.text), ['(1) 첫째 고려', '(2) 둘째 고려', '마지막 고려 문단이다.']);
  assert.equal(r.notes.length, 1);
});

test('Codex-2: 여러 행에 걸친 소범주 칸의 합침 범위를 보존한다', () => {
  const t = {
    rows: 6, cols: 3,
    cells: [
      cell(0, 0, 1, 2, '핵심 아이디어'), cell(0, 2, 1, 1, '• 가짜'),
      cell(1, 0, 1, 2, '범주'), cell(1, 2, 1, 1, '내용 요소'),
      cell(2, 0, 3, 1, '지식·이해'), cell(2, 1, 2, 1, '두 줄 소범주'), cell(2, 2, 1, 1, '• 가'),
      cell(3, 2, 1, 1, '• 나'),
      cell(4, 1, 1, 1, '한 줄 소범주'), cell(4, 2, 1, 1, '• 다'),
      cell(5, 0, 1, 2, '과정·기능'), cell(5, 2, 1, 1, '• 라'),
    ],
  };
  const res = parseContentTable(t);
  assert.equal(res.ok, true);
  const rows = res.value.categories[0].rows;
  assert.deepEqual(rows.map((r) => [r.subCategory, r.subCategoryRowSpan, r.subCategoryFromRow]), [
    ['두 줄 소범주', 2, 2],
    [null, null, 2],
    ['한 줄 소범주', 1, 4],
  ]);
});

test('Codex2-1: 정상 해설 바로 뒤의 읽지 못한 코드 문단은 앞 해설에 붙이지 않고 분리해 보고한다', () => {
  const P = [
    '(1) 영역', '[9가01-01] 문장이다.', '[9가01-02] 둘째 문장이다.',
    '(가) 성취기준 해설', '[9가01-01]은 정상 해설이다.', '[9가01(02]에서는 코드 표기가 깨진 해설이다.', '(2) 다음 영역', '[9가02-01] 다음.',
  ];
  const rows = [
    { code: '[9가01-01]', index: 1, id: 'b9:[9가01-01]', book: '별책 9' },
    { code: '[9가01-02]', index: 2, id: 'b9:[9가01-02]', book: '별책 9' },
    { code: '[9가02-01]', index: 7, id: 'b9:[9가02-01]', book: '별책 9' },
  ];
  const r = extractBookCommentary(P, rows);
  assert.deepEqual(r.byStandard.get('b9:[9가01-01]').paragraphs, ['[9가01-01]은 정상 해설이다.']);
  assert.deepEqual(r.notes[0].explOrphans, ['[9가01(02]에서는 코드 표기가 깨진 해설이다.']);
  assert.deepEqual(r.codeLike.map((c) => c.code), ['[9가01(02]']);
});

test('Codex2-2: 파일 끝의 짧은 번호 문단은 본문으로 보존한다', () => {
  const P = ['(1) 영역', '[9가01-01] 문장이다.', '(가) 성취기준 해설', '[9가01-01]은 해설이다.', '(나) 성취기준 적용 시 고려 사항', '고려 한 줄.', '(1) 마지막 짧은 번호 문단'];
  const rows = [{ code: '[9가01-01]', index: 1, id: 'b9:[9가01-01]', book: '별책 9' }];
  const r = extractBookCommentary(P, rows);
  assert.deepEqual(r.notes[0].consParagraphs.map((p) => p.text), ['고려 한 줄.', '(1) 마지막 짧은 번호 문단']);
  assert.match(r.notes[0].warnings.join(), /제목이 아닌 본문/);
  // 해설 자리의 파일 끝 번호 문단도 보존한다
  const r2 = extractBookCommentary(['(1) 영역', '[9가01-01] 문장이다.', '(가) 성취기준 해설', '[9가01-01]은 해설이다.', '(1) 끝 문단'], rows);
  assert.deepEqual(r2.notes[0].explOrphans, ['(1) 끝 문단']);
});

test('Codex3-1: 정상 코드 뒤에 읽지 못하는 코드가 나열된 해설은 부분 성공으로 붙이지 않고 분리해 보고한다', () => {
  const partial = parseLeader('[9가01-01], [9가01(02] 이 성취기준은 …');
  assert.equal(partial.incomplete, true);
  assert.equal(partial.badToken, '[9가01(02]');
  assert.equal(parseLeader('[9가01-01][1단계] 이 문단 …').incomplete, undefined, '코드 모양이 아닌 괄호는 부분 판독 실패가 아니다');
  const P = [
    '(1) 영역', '[9가01-01] 문장이다.', '[9가01-02] 둘째 문장이다.',
    '(가) 성취기준 해설', '[9가01-01], [9가01(02] 이 성취기준은 깨진 코드 나열이다.', '(2) 다음 영역', '[9가02-01] 다음.',
  ];
  const rows = [
    { code: '[9가01-01]', index: 1, id: 'b9:[9가01-01]', book: '별책 9' },
    { code: '[9가01-02]', index: 2, id: 'b9:[9가01-02]', book: '별책 9' },
    { code: '[9가02-01]', index: 6, id: 'b9:[9가02-01]', book: '별책 9' },
  ];
  const r = extractBookCommentary(P, rows);
  assert.equal(r.byStandard.size, 0, '첫 코드에만 붙으면 안 된다');
  assert.deepEqual(r.notes[0].explOrphans, ['[9가01-01], [9가01(02] 이 성취기준은 깨진 코드 나열이다.']);
  assert.deepEqual(r.codeLike.map((c) => c.code), ['[9가01(02]']);
});

test('Codex3-2: 한 성취기준이 서로 다른 공유 해설 문단에 속하면 문단별 공유 관계를 모두 보존한다', () => {
  const P = [
    '(1) 영역', '[9가01-01] a.', '[9가01-02] b.', '[9가01-03] c.',
    '(가) 성취기준 해설', '[9가01-01], [9가01-02] 첫 공유 문단이다.', '[9가01-01], [9가01-03] 둘째 공유 문단이다.', '(2) 다음', '[9가02-01] d.',
  ];
  const rows = ['01', '02', '03'].map((n, i) => ({ code: `[9가01-${n}]`, index: 1 + i, id: `b9:[9가01-${n}]`, book: '별책 9' }));
  rows.push({ code: '[9가02-01]', index: 8, id: 'b9:[9가02-01]', book: '별책 9' });
  const r = extractBookCommentary(P, rows);
  const a = r.byStandard.get('b9:[9가01-01]');
  assert.deepEqual(a.shares.map((x) => x.ids), [['b9:[9가01-01]', 'b9:[9가01-02]'], ['b9:[9가01-01]', 'b9:[9가01-03]']]);
  assert.deepEqual(a.shares.map((x) => x.continuation), [false, false]);
  assert.deepEqual(a.sharedWith, ['b9:[9가01-01]', 'b9:[9가01-02]', 'b9:[9가01-03]'], 'sharedWith 는 모든 공유 대상의 합집합');
  assert.deepEqual(r.byStandard.get('b9:[9가01-02]').shares.map((x) => x.ids.length), [2]);
});

test('Codex4-1: 이어지는 문단도 paragraphs 와 1:1 로 공유 관계를 갖는다', () => {
  const P = [
    '(1) 영역', '[9가01-01] a.', '[9가01-02] b.', '[9가01-03] c.',
    '(가) 성취기준 해설', '[9가01-01], [9가01-02] 첫 공유 문단이다.', '코드 없이 이어지는 문단이다.', '[9가01-01], [9가01-03] 둘째 공유 문단이다.', '(2) 다음', '[9가02-01] d.',
  ];
  const rows = ['01', '02', '03'].map((n, i) => ({ code: `[9가01-${n}]`, index: 1 + i, id: `b9:[9가01-${n}]`, book: '별책 9' }));
  rows.push({ code: '[9가02-01]', index: 9, id: 'b9:[9가02-01]', book: '별책 9' });
  const r = extractBookCommentary(P, rows);
  const a = r.byStandard.get('b9:[9가01-01]');
  assert.equal(a.paragraphs.length, 3);
  assert.equal(a.shares.length, a.paragraphs.length, '문단 수와 공유 항목 수가 같아야 한다');
  assert.deepEqual(a.shares.map((x) => [x.continuation, x.ids]), [
    [false, ['b9:[9가01-01]', 'b9:[9가01-02]']],
    [true, ['b9:[9가01-01]', 'b9:[9가01-02]']],
    [false, ['b9:[9가01-01]', 'b9:[9가01-03]']],
  ]);
});

test('AGY1-1: parseLeader 는 다음 토큰이 유효할 때만 이음 상태와 위치를 확정한다', () => {
  const a = parseLeader('[9가01-01][1단계] 이 문단 …');
  assert.equal(a.tokens[0].joinNext, null);
  assert.equal(a.leader, '[9가01-01]');
  const b = parseLeader('[9가01-01], [1단계] 이 문단 …');
  assert.equal(b.leader, '[9가01-01]', '딸린 쉼표를 leader 에 넣지 않는다');
  assert.equal(b.tokens[0].joinNext, null);
  const c = parseLeader('[9가01-01]~[1단계] 이 문단 …');
  assert.equal(c.tokens[0].joinNext, null, '단일 코드를 range 로 만들지 않는다');
  const d = parseLeader('[9가01-01], [[9가01-02] 둘째 …');
  assert.deepEqual(d.tokens.map((t) => t.code), ['[9가01-01]', '[9가01-02]'], '뒤 토큰의 [[ 오기를 보정한다');
  const e = parseLeader('[9가01-01], [9사(일사]11-01]에서는 …');
  assert.equal(e.incomplete, true);
  assert.equal(e.badToken, '[9사(일사]11-01]');
  assert.equal(e.leader, '[9가01-01]');
});

test('AGY1-2: 별책별 applicationNotes 합계와 totals·산출물 길이가 같다', () => {
  const sum = report.commentary.books.reduce((a, b) => a + b.applicationNotes, 0);
  assert.equal(sum, report.commentary.totals.applicationNotes);
  assert.equal(sum, commentary.applicationNotes.length);
  for (const b of report.commentary.books) {
    assert.equal(b.applicationNotes, commentary.applicationNotes.filter((n) => n.book === b.book).length, b.book);
    assert.ok(b.applicationNotesWithConsiderations <= b.applicationNotes);
  }
});

test('AGY1-3: explanationOrphans 도 수식 처리를 거친다', () => {
  const P = ['(1) 영역', '[9가01-01] 문장이다.', '(가) 성취기준 해설', '이 영역에서는 {{EQ:times}} 가 쓰인다.', '[9가99-01]은 {{EQ:div}} 를 말한다.'];
  const rows = [{ code: '[9가01-01]', index: 1, id: 'b9:[9가01-01]', book: '별책 9' }];
  const r = extractBookCommentary(P, rows);
  assert.deepEqual(r.notes[0].explOrphans, ['이 영역에서는 × 가 쓰인다.', '[9가99-01]은 ÷ 를 말한다.']);
  assert.match(r.notes[0].warnings.join(), /수식/);
});

test('AGY1-4: 역순 범위와 시작 코드 없는 범위는 부분 연결하지 않고 미연결로 보고한다', () => {
  const rows = ['01', '02', '03'].map((n, i) => ({ code: `[9가01-${n}]`, index: 1 + i, id: `b9:[9가01-${n}]`, book: '별책 9' }));
  rows.push({ code: '[9가02-01]', index: 7, id: 'b9:[9가02-01]', book: '별책 9' });
  const mk = (leaderLine) => extractBookCommentary(['(1) 영역', '[9가01-01] a.', '[9가01-02] b.', '[9가01-03] c.', '(가) 성취기준 해설', leaderLine, '(2) 다음', '[9가02-01] d.'], rows);
  const rev = mk('[9가01-03]~[9가01-01] 역순 범위 해설이다.');
  assert.equal(rev.byStandard.size, 0);
  assert.ok(rev.orphans.length > 0, '역순 범위가 보고되어야 한다');
  assert.equal(rev.notes[0].explOrphans.length, 1);
  const rev2 = mk('[9가01-03∼01] 역순 접미 범위다.'.replace('03∼01', '03∼01'));
  assert.equal(rev2.byStandard.size, 0);
  const missing = mk('[9가09-01]~[9가01-03] 시작 코드가 없는 범위다.');
  assert.equal(missing.byStandard.size, 0, '끝 코드에만 부분 연결되면 안 된다');
  assert.ok(missing.orphans.some((o) => o.code === '[9가09-01]'));
  assert.equal(missing.notes[0].explOrphans.length, 1);
});

test('AGY1-5: codeLikeLead 는 [1단계] 같은 일반 대괄호를 코드로 보지 않는다', () => {
  assert.equal(codeLikeLead('[1단계] 이어지는 문단이다.'), false);
  assert.equal(codeLikeLead('[1학년]은 …'), false);
  assert.equal(codeLikeLead('[9사(일사]11-01]에서는 …'), true);
  const P = ['(1) 영역', '[9가01-01] a.', '(가) 성취기준 해설', '[9가01-01]은 해설이다.', '[1단계] 이어지는 문단이다.'];
  const r = extractBookCommentary(P, [{ code: '[9가01-01]', index: 1, id: 'b9:[9가01-01]', book: '별책 9' }]);
  assert.deepEqual(r.byStandard.get('b9:[9가01-01]').paragraphs, ['[9가01-01]은 해설이다.', '[1단계] 이어지는 문단이다.']);
  assert.equal(r.codeLike.length, 0);
});

test('AGY1-6: 공백·한글이 든 경로에서도 CLI 가 실행된다(조용히 건너뛰지 않는다)', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'kr2022-경로 '));
  const dest = path.join(base, '한글 폴더');
  cpSync(path.resolve(__dirname, '../scripts/kr2022'), dest, { recursive: true });
  const r = spawnSync(process.execPath, [path.join(dest, 'extract-commentary.mjs')], { encoding: 'utf8' });
  assert.notEqual(r.status, 0, '인자 없이 실행하면 --raw-dir 오류로 실패해야 한다(종료 코드 0 은 조용한 건너뜀)');
  assert.match(r.stderr, /--raw-dir/);
});

test('Codex6-1: extract-standards.mjs 도 공백·한글 경로에서 조용히 건너뛰지 않는다', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'kr2022-경로 '));
  const dest = path.join(base, '한글 폴더');
  cpSync(path.resolve(__dirname, '../scripts/kr2022'), dest, { recursive: true });
  const r = spawnSync(process.execPath, [path.join(dest, 'extract-standards.mjs')], { encoding: 'utf8' });
  assert.notEqual(r.status, 0, '인자 없이 실행하면 --raw-dir 오류로 실패해야 한다(종료 코드 0 은 조용한 건너뜀)');
  assert.match(r.stderr, /--raw-dir/);
});

test('미처리 범위는 알려진 한계로 고정한다: 늘거나 줄면 README 의 한계 목록을 함께 고친다', () => {
  const t = report.commentary.totals;
  assert.equal(t.commentaryCodesWithoutStandard, 12, '연결하지 못한 해설 코드 수');
  assert.equal(report.commentary.unlinkedCommentaryCodes.length, t.commentaryCodesWithoutStandard);
  assert.equal(t.contentTablesUnread, 3, '읽지 못한 내용 체계 표 수');
  assert.equal(t.contentTablesRead, 541, '읽은 내용 체계 표 수');
  assert.equal(contentSystem.unreadTables.length, t.contentTablesUnread);
  assert.equal(contentSystem.tables.length, t.contentTablesRead);
});

test('이 계획이 쓰는 입력(해설 네 건)에는 미처리가 없다', () => {
  const unlinked = new Set(report.commentary.unlinkedCommentaryCodes.map((u) => u.code));
  for (const [id, book] of [['b7:[6사05-01]', '별책 7'], ['b5:[6국04-03]', '별책 5'], ['b14:[9영02-03]', '별책 14'], ['b9:[10통과2-02-05]', '별책 9']]) {
    const std = stdById.get(id);
    assert.ok(std, id);
    assert.ok(!unlinked.has(std.code), `${std.code} 가 연결하지 못한 해설에 들어 있다`);
    assert.equal(std.source.book, book);
    assert.ok(!report.commentary.booksWithoutReadableContentTable.includes(book), `${book} 의 내용 체계 표를 읽지 못했다`);
    assert.ok(report.commentary.books.find((b) => b.book === book).contentTablesUnread.length === 0, `${book} 에 못 읽은 표가 있다`);
  }
});

test('Codex8-1: README 는 null 1,751개를 "추출 결과가 null 인 수"로 설명하고 원문에 해설이 없는 수로 단정하지 않는다', () => {
  const readme = readFileSync(path.join(DIR, 'README.md'), 'utf8');
  const n = report.commentary.totals.withoutCommentary.toLocaleString('en-US');
  assert.equal(n, '1,751');
  assert.ok(readme.includes(`추출 결과가 \`null\`인 성취기준은 ${n}개`), 'README 가 null 수를 추출 결과로 정의해야 한다');
  assert.ok(!/\*\*해설 없음\*\*은 원문에 그 성취기준의 해설이 없다는 뜻/.test(readme), 'null 전부를 원문에 해설이 없는 것으로 설명하면 안 된다');
  assert.ok(!/\*\*해설이 없으면 `null`\*\*/.test(readme), '필드 설명도 추출 결과 기준이어야 한다');
});

test('AC-6: standards.json 은 이 작업 시점의 내용과 바이트 단위로 같다(sha256 고정)', () => {
  const sha = createHash('sha256').update(readFileSync(path.join(DIR, 'standards.json'))).digest('hex');
  assert.equal(sha, 'be00482c5d292282c32784761c00c816b2ed1e98b998bb8ba77299b728dcc580');
});

// ---- 원문 재추출(KR2022_RAW_DIR 이 있을 때만) ---------------------------------------------------

test('AC-4: 원문 sha256 이 sources.json 과 다르면 추출을 멈춘다', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kr2022-bad-'));
  const first = sources.books[0];
  const hwp = first.files.find((f) => f.format === 'hwp');
  writeFileSync(path.join(dir, hwp.fileName), 'not the real file');
  assert.throws(
    () => run({ rawDir: dir, sources: { ...sources, books: [first] }, standardsDoc, existingReport: null }),
    (e) => /sha256 mismatch/.test(e.message) && e.message.includes(hwp.fileName),
  );
});

test('AC-4: 원문 재추출이 commentary.json·content-system.json·보고서와 바이트 동일 (KR2022_RAW_DIR 있을 때만)', (t) => {
  const raw = process.env.KR2022_RAW_DIR;
  if (!raw || !existsSync(raw)) {
    console.log('[kr2022] KR2022_RAW_DIR가 없어 원문 재추출 비교를 건너뜁니다(skip).');
    t.skip('KR2022_RAW_DIR not set');
    return;
  }
  const existing = JSON.parse(JSON.stringify(report));
  delete existing.commentary;
  const out = run({ rawDir: raw, sources, standardsDoc, existingReport: existing });
  const same = (file, obj) => readFileSync(path.join(DIR, file), 'utf8') === JSON.stringify(obj, null, 2) + '\n';
  assert.ok(same('commentary.json', out.commentary), 'commentary.json 이 다르다');
  assert.ok(same('content-system.json', out.contentSystem), 'content-system.json 이 다르다');
  assert.ok(same('extraction-report.json', out.report), 'extraction-report.json 이 다르다');
  const again = run({ rawDir: raw, sources, standardsDoc, existingReport: existing });
  assert.equal(JSON.stringify(again.commentary), JSON.stringify(out.commentary), '같은 입력인데 출력이 다르다');
});
