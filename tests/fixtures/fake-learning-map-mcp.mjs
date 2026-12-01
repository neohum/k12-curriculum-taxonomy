#!/usr/bin/env node
/**
 * 테스트용 가짜 학습 지도 MCP 서버(stdio, 줄 단위 JSON-RPC).
 * 외부 서버의 데이터는 하나도 들어 있지 않다. 레코드는 모두 테스트를 위해 지어낸 값이고
 * 문장에 "가짜"를 넣어 실제 성취기준과 헷갈리지 않게 했다.
 *
 * 사용: node fake-learning-map-mcp.mjs <mode>
 *   secondary | special | crash | garbage | silent | tool-error
 *   null-line   : initialize에 JSON 원시값 `null` 한 줄로 답한다
 *   null-result : tools/call에 result: null로 답한다
 *   env-echo    : 받은 환경 변수 이름 목록을 officialText에 담아 돌려준다
 *   ignore-term : SIGTERM을 무시하고 답하지 않는다. argv[3]에 pid를 적는다
 */
import fs from "node:fs";
import readline from "node:readline";

const mode = process.argv[2] || "secondary";

if (mode === "ignore-term") {
  process.on("SIGTERM", () => {});
  if (process.argv[3]) fs.writeFileSync(process.argv[3], String(process.pid));
  setInterval(() => {}, 1000);
}

if (mode === "crash") process.exit(3);

const SECONDARY = {
  "[9과01-01]": { key: "fake:[9과01-01]", code: "[9과01-01]", subjectKorean: "과학", gradeBand: "7-9", officialText: "가짜 문장: 테스트용 중학교 과학 레코드" },
  "[12스문01-01]": { key: "fake:[12스문01-01]", code: "[12스문01-01]", subjectKorean: "스포츠 문화", gradeBand: "11-12", officialText: "가짜 문장: 테스트용 공유 코드 레코드" },
  "[9가짜01-01]": { key: "fake:[9가짜01-01]", code: "[9가짜01-01]", subjectKorean: "가짜 과목", gradeBand: "7-9", officialText: "가짜 문장: 이 저장소에 없는 코드" }
};

const SPECIAL = {
  "[2가짜생01-01]": [{ key: "fake:[2가짜생01-01]", code: "[2가짜생01-01]", subjectKorean: "가짜 생활", gradeBand: "e1-2", officialText: "가짜 문장: 테스트용 특수교육 레코드" }],
  // 일반 교육과정과 코드 모양이 같은 가짜 레코드. 다른 고시이므로 잇지 않아야 한다.
  "[2국01-01]": [{ key: "fake:[2국01-01]", code: "[2국01-01]", subjectKorean: "가짜 국어", gradeBand: "e1-2", officialText: "가짜 문장: 코드만 겹치는 특수교육 레코드" }]
};

const TRANSITIONS = {
  "[9과01-01]": {
    queryTopicIds: ["fake.topic.middle.1"],
    asFrom: [{ id: "fake.transition.1", fromTopicIds: ["fake.topic.middle.1"], toTopicIds: ["fake.topic.high.1"], note: "가짜 전이" }],
    asTo: []
  }
};

const norm = c => `[${String(c || "").trim().replace(/^\[/, "").replace(/\]$/, "")}]`;
const ok = payload => ({ content: [{ type: "text", text: JSON.stringify(payload) }] });
const fail = text => ({ content: [{ type: "text", text }], isError: true });

function callTool(name, args) {
  if (mode === "tool-error") return fail("가짜 도구 오류");
  if (mode === "garbage") return { content: [{ type: "text", text: "not json" }] };
  if (mode === "env-echo") {
    return ok({ code: "[9과01-01]", subjectKorean: "과학", officialText: JSON.stringify(Object.keys(process.env).sort()) });
  }
  if (name === "get_standard") {
    const code = norm(args.code);
    if (mode === "special") return SPECIAL[code] ? ok({ results: SPECIAL[code] }) : fail(`성취기준 ${code}을(를) 찾을 수 없습니다.`);
    return SECONDARY[code] ? ok(SECONDARY[code]) : fail(`성취기준 ${code}을(를) 찾을 수 없습니다.`);
  }
  if (name === "get_transitions") {
    const t = TRANSITIONS[norm(args.standardCode)];
    return t ? ok(t) : fail("가짜: 전이 없음");
  }
  return fail(`unknown tool ${name}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (mode === "silent" || mode === "ignore-term") return;
  if (mode === "null-line") {
    process.stdout.write("null\n");
    return;
  }
  const reply = result => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
  if (msg.method === "initialize") {
    reply({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake-learning-map", version: "0.0.0" } });
  } else if (msg.method === "tools/call") {
    if (mode === "null-result") {
      reply(null);
      return;
    }
    reply(callTool(msg.params.name, msg.params.arguments || {}));
  }
});
