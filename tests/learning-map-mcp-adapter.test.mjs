import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLearningMapClient, resolveLearningMapConfig, loadSourcePins, LEARNING_MAP_SOURCES, SOURCE_PINS_PATH,
  mapExternalRecord, clampTimeout, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS
} from "../src/adapters/learning-map-mcp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(__dirname, "fixtures", "fake-learning-map-mcp.mjs");

function envFor(mode, key = "K12_LEARNING_MAP_SECONDARY_CMD", extra = {}) {
  return { PATH: process.env.PATH, [key]: JSON.stringify([process.execPath, FAKE, mode]), ...extra };
}

test("설정이 없으면 꺼져 있고 외부 프로세스를 띄우지 않는다", async () => {
  let called = 0;
  const client = createLearningMapClient({ env: {}, call: async () => { called += 1; return { isError: false, text: "{}" }; } });
  assert.equal(client.isEnabled("secondary"), false);
  assert.equal(client.isEnabled("special-education"), false);
  const r = await client.lookupStandard("secondary", "[9과01-01]");
  assert.equal(r.enabled, false);
  assert.equal(r.status, "disabled");
  assert.deepEqual(r.records, []);
  const t = await client.lookupTransitions("[9과01-01]");
  assert.equal(t.status, "disabled");
  assert.equal(t.official, null);
  assert.equal(t.recommendedPlacement, null);
  assert.equal(called, 0);
});

test("명령 값이 JSON 배열이 아니면 켜지지 않고 config-error를 돌려준다", async () => {
  const cfg = resolveLearningMapConfig({ K12_LEARNING_MAP_SECONDARY_CMD: "node server.mjs; rm -rf /" });
  assert.equal(cfg.sources.secondary.command, null);
  assert.match(cfg.sources.secondary.error, /JSON 배열/);
  const client = createLearningMapClient({ env: { K12_LEARNING_MAP_SECONDARY_CMD: "node x" } });
  const r = await client.lookupStandard("secondary", "[9과01-01]");
  assert.equal(r.status, "config-error");
  assert.deepEqual(r.records, []);
});

test("코드가 정확히 같으면 공식 항목에 잇는다(가짜 중등 서버)", async () => {
  const client = createLearningMapClient({ env: envFor("secondary") });
  const r = await client.lookupStandard("secondary", "9과01-01");
  assert.equal(r.status, "ok");
  assert.equal(r.pin.commit, "5f84cc5aa012bde62c7e3dab622992ef4560b491");
  assert.equal(r.records.length, 1);
  const rec = r.records[0];
  assert.equal(rec.mapping, "exact-code");
  assert.equal(rec.ambiguous, false);
  assert.equal(rec.official.length, 1);
  assert.equal(rec.official[0].id, "b9:[9과01-01]");
  // 공식 문장은 standards.json 값 그대로이고, 외부(가짜) 문장과 같지 않다고 표시된다.
  assert.notEqual(rec.official[0].text, rec.externalText);
  assert.equal(rec.official[0].textMatchesExternal, false);
});

test("두 과목이 공유하는 코드는 외부 과목명으로 좁힌다", async () => {
  const client = createLearningMapClient({ env: envFor("secondary") });
  const r = await client.lookupStandard("secondary", "[12스문01-01]");
  const rec = r.records[0];
  assert.equal(rec.mapping, "exact-code");
  assert.equal(rec.ambiguous, false);
  assert.deepEqual(rec.official.map(o => o.id), ["b11:[12스문01-01]"]);
});

test("이 저장소에 없는 코드는 external-unmapped로 그대로 돌려준다", async () => {
  const client = createLearningMapClient({ env: envFor("secondary") });
  const r = await client.lookupStandard("secondary", "[9가짜01-01]");
  assert.equal(r.status, "ok");
  const rec = r.records[0];
  assert.equal(rec.mapping, "external-unmapped");
  assert.equal(rec.externalCode, "[9가짜01-01]");
  assert.deepEqual(rec.official, []);
});

test("특수교육 서버 결과는 코드가 겹쳐도 잇지 않는다(다른 고시)", async () => {
  const client = createLearningMapClient({ env: envFor("special", "K12_LEARNING_MAP_SPECIAL_CMD") });
  assert.equal(client.isEnabled("secondary"), false);
  for (const code of ["[2가짜생01-01]", "[2국01-01]"]) {
    const r = await client.lookupStandard("special-education", code);
    assert.equal(r.status, "ok");
    assert.equal(r.pin.commit, "957e04e6f7b14df3e03080c6c1c0c76664acc5b5");
    assert.equal(r.records[0].mapping, "external-unmapped");
    assert.deepEqual(r.records[0].official, []);
    assert.match(r.records[0].reason, /제2022-34호/);
  }
});

test("전이는 공식 대응과 권장 배치를 나눠 돌려준다", async () => {
  const client = createLearningMapClient({ env: envFor("secondary") });
  const t = await client.lookupTransitions("[9과01-01]");
  assert.equal(t.status, "ok");
  assert.equal(t.official.mapping, "exact-code");
  assert.equal(t.official.official[0].id, "b9:[9과01-01]");
  assert.equal(t.recommendedPlacement.binding, false);
  assert.equal(t.recommendedPlacement.basis, "external-model");
  assert.equal(t.recommendedPlacement.asFrom.length, 1);
});

test("서버 오류는 예외 없이 빈 결과가 된다", async () => {
  const cases = [
    ["crash", "error"],
    ["garbage", "error"],
    ["tool-error", "tool-error"],
    ["null-line", "error"],
    ["null-result", "error"]
  ];
  for (const [mode, status] of cases) {
    const client = createLearningMapClient({ env: envFor(mode) });
    const r = await client.lookupStandard("secondary", "[9과01-01]");
    assert.equal(r.status, status, mode);
    assert.equal(r.enabled, true);
    assert.deepEqual(r.records, [], mode);
  }
  // 없는 실행 파일
  const missing = createLearningMapClient({ env: { PATH: process.env.PATH, K12_LEARNING_MAP_SECONDARY_CMD: JSON.stringify(["/nonexistent/k12-fake-mcp"]) } });
  const m = await missing.lookupStandard("secondary", "[9과01-01]");
  assert.equal(m.status, "error");
  assert.deepEqual(m.records, []);
  // 응답하지 않는 서버는 시간 초과로 끊는다
  const silent = createLearningMapClient({ env: envFor("silent", "K12_LEARNING_MAP_SECONDARY_CMD", { K12_LEARNING_MAP_TIMEOUT_MS: "300" }) });
  const s = await silent.lookupStandard("secondary", "[9과01-01]");
  assert.equal(s.status, "error");
  assert.match(s.error, /시간 초과/);
  assert.deepEqual(s.records, []);
});

test("source-pins.json은 두 외부 저장소를 커밋 sha와 sha256으로 고정하고 데이터를 담지 않는다", () => {
  const pins = loadSourcePins();
  const repos = Object.values(LEARNING_MAP_SOURCES).map(s => s.repo).sort();
  assert.deepEqual(pins.map(p => p.repo).sort(), repos);
  for (const p of pins) {
    assert.match(p.commit, /^[0-9a-f]{40}$/);
    assert.match(p.retrievedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    assert.equal(p.license.status, "NOASSERTION — runtime lookup only, no copy");
    for (const h of Object.values(p.files)) assert.match(h, /^[0-9a-f]{64}$/);
  }
  // 외부 데이터 파일을 저장소에 두지 않았는지: data/external에는 고정 파일만 있다.
  assert.deepEqual(fs.readdirSync(path.dirname(SOURCE_PINS_PATH)), ["source-pins.json"]);
});

test("자식 프로세스에는 허용한 환경 변수만 넘어간다(토큰·키 차단)", async () => {
  const client = createLearningMapClient({
    env: envFor("env-echo", "K12_LEARNING_MAP_SECONDARY_CMD", { SECRET_TOKEN: "do-not-leak", TELEGRAM_BOT_TOKEN: "x", HOME: process.env.HOME ?? "/tmp" })
  });
  const r = await client.lookupStandard("secondary", "[9과01-01]");
  assert.equal(r.status, "ok");
  const keys = JSON.parse(r.records[0].externalText);
  assert.ok(keys.includes("PATH"));
  for (const k of ["SECRET_TOKEN", "TELEGRAM_BOT_TOKEN", "K12_LEARNING_MAP_SECONDARY_CMD"]) assert.ok(!keys.includes(k), k);
});

test("공유 코드는 과목명이 없거나 맞지 않으면 ambiguous: true로 두 항목을 모두 준다", () => {
  const src = LEARNING_MAP_SOURCES.secondary;
  for (const subjectKorean of [undefined, "없는 가짜 과목"]) {
    const rec = mapExternalRecord({ code: "[12스문01-01]", subjectKorean }, src);
    assert.equal(rec.mapping, "exact-code");
    assert.equal(rec.ambiguous, true);
    assert.deepEqual(rec.official.map(o => o.id).sort(), ["b11:[12스문01-01]", "b16:[12스문01-01]"]);
  }
});

test("대기 시간은 최소·최대로 자르고 잘못된 값은 기본값", () => {
  assert.equal(clampTimeout(undefined), DEFAULT_TIMEOUT_MS);
  assert.equal(clampTimeout("abc"), DEFAULT_TIMEOUT_MS);
  assert.equal(clampTimeout("1"), MIN_TIMEOUT_MS);
  assert.equal(clampTimeout("-5"), MIN_TIMEOUT_MS);
  assert.equal(clampTimeout("99999999999"), MAX_TIMEOUT_MS);
  assert.equal(clampTimeout("2500"), 2500);
  assert.equal(resolveLearningMapConfig({ K12_LEARNING_MAP_TIMEOUT_MS: "3000000000" }).timeoutMs, MAX_TIMEOUT_MS);
});

test("SIGTERM을 무시하는 서버는 시간 초과 뒤 SIGKILL로 끝낸다", async () => {
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "k12-lm-")), "pid");
  const client = createLearningMapClient({
    env: {
      PATH: process.env.PATH,
      K12_LEARNING_MAP_SECONDARY_CMD: JSON.stringify([process.execPath, FAKE, "ignore-term", pidFile]),
      K12_LEARNING_MAP_TIMEOUT_MS: "300"
    }
  });
  const r = await client.lookupStandard("secondary", "[9과01-01]");
  assert.equal(r.status, "error");
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const deadline = Date.now() + 4000;
  while (alive() && Date.now() < deadline) await new Promise(res => setTimeout(res, 100));
  assert.equal(alive(), false);
});
