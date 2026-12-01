/**
 * 외부 학습 지도 MCP 서버(raphysicst-create의 korean-secondary-learning-map-mcp,
 * korean-special-education-learning-map-mcp)를 실행 시점에만 조회하는 선택형 어댑터.
 *
 * - 두 저장소는 GitHub 라이선스 판정이 NOASSERTION이라 데이터·코드를 이 저장소에 복사하지 않는다.
 *   응답은 호출한 쪽에 돌려줄 뿐 파일로 남기지 않는다(docs/external-learning-maps.md).
 * - 사용자가 환경 변수로 로컬 실행 명령을 지정했을 때만 켜진다. 기본은 꺼져 있고 네트워크도 쓰지 않는다.
 * - 외부 성취기준 코드가 data/kr-2022/standards.json의 코드와 정확히 같을 때만 공식 항목에 잇는다.
 *   같은 코드가 없으면 "external-unmapped"로 그대로 돌려주고, 비슷한 코드를 추정하지 않는다.
 * - 공식 성취기준(official)과 외부 서버의 권장 배치(recommendedPlacement: 중→고 전이 등)는 다른
 *   필드로 나눈다. 권장 배치는 외부 모델의 제안이지 고시 내용이 아니다.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { loadOfficial, getByCode, normalizeOfficialCode } from "../core/kr2022/official.mjs";

export const SOURCE_PINS_PATH = fileURLToPath(new URL("../../data/external/source-pins.json", import.meta.url));

/*
 * mapsToOfficial: 이 저장소의 standards.json(교육부 고시 제2022-33호)과 같은 코드 체계인가.
 * 특수교육 기본 교육과정은 고시 제2022-34호(제2026-2호 일부개정)라 코드 모양이 같아도 다른
 * 성취기준이다. 그래서 코드가 우연히 같아도 잇지 않는다.
 */
export const LEARNING_MAP_SOURCES = Object.freeze({
  secondary: Object.freeze({
    key: "secondary",
    repo: "raphysicst-create/korean-secondary-learning-map-mcp",
    envCommand: "K12_LEARNING_MAP_SECONDARY_CMD",
    mapsToOfficial: true
  }),
  "special-education": Object.freeze({
    key: "special-education",
    repo: "raphysicst-create/korean-special-education-learning-map-mcp",
    envCommand: "K12_LEARNING_MAP_SPECIAL_CMD",
    mapsToOfficial: false,
    unmappedReason: "특수교육 교육과정(고시 제2022-34호·제2026-2호)은 이 저장소의 제2022-33호 성취기준과 다른 고시라 코드로 잇지 않는다."
  })
});

export const DEFAULT_TIMEOUT_MS = 10000;
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 60000;
// SIGTERM을 무시하는 서버를 남기지 않도록, 이 유예 뒤에도 살아 있으면 SIGKILL을 보낸다.
const KILL_GRACE_MS = 1000;
const PROTOCOL_VERSION = "2025-06-18";

// 외부 프로세스에 넘길 환경 변수. 토큰·키가 섞인 부모 환경 전체를 넘기지 않는다.
const CHILD_ENV_ALLOW = ["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG", "npm_config_cache"];

/**
 * 환경 변수에서 소스별 실행 명령을 읽는다. 값은 JSON 배열(["node","/경로/src/cli.mjs"])만 받는다.
 * 셸 문자열은 해석하지 않는다(따옴표·치환으로 다른 명령이 끼어드는 것을 막기 위해).
 * @returns {{ sources: Record<string, {command: string[]|null, error: string|null}>, timeoutMs: number }}
 */
export function resolveLearningMapConfig(env = process.env) {
  const sources = {};
  for (const src of Object.values(LEARNING_MAP_SOURCES)) {
    const raw = env[src.envCommand];
    if (raw === undefined || String(raw).trim() === "") {
      sources[src.key] = { command: null, error: null };
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(x => typeof x === "string" && x.length > 0)) {
      sources[src.key] = { command: null, error: `${src.envCommand}는 문자열 JSON 배열이어야 합니다(예: ["node","/경로/src/cli.mjs"]).` };
      continue;
    }
    sources[src.key] = { command: parsed, error: null };
  }
  return { sources, timeoutMs: clampTimeout(env.K12_LEARNING_MAP_TIMEOUT_MS) };
}

/** 대기 시간을 [MIN_TIMEOUT_MS, MAX_TIMEOUT_MS]로 자른다. 값이 없거나 숫자가 아니면 기본값. */
export function clampTimeout(value) {
  if (value === undefined || value === null || String(value).trim() === "") return DEFAULT_TIMEOUT_MS;
  const t = Number(value);
  if (!Number.isFinite(t)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(t)));
}

/** data/external/source-pins.json을 읽는다. 없거나 깨졌으면 빈 목록. */
export function loadSourcePins(filePath = SOURCE_PINS_PATH) {
  try {
    const doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(doc.sources) ? doc.sources : [];
  } catch {
    return [];
  }
}

function stopChild(child) {
  child.kill("SIGTERM");
  if (child.exitCode !== null || child.signalCode !== null) return;
  const t = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, KILL_GRACE_MS);
  t.unref();
  child.once("exit", () => clearTimeout(t));
}

function childEnv(env) {
  const out = {};
  for (const k of CHILD_ENV_ALLOW) if (env[k] !== undefined) out[k] = env[k];
  return out;
}

/**
 * stdio MCP 서버를 띄워 initialize → tools/call 한 번을 하고 종료한다.
 * 줄 단위 JSON-RPC(MCP stdio 전송 규약)만 구현한다.
 * @returns {Promise<{ isError: boolean, text: string }>}
 */
export function callMcpTool(command, toolName, args, { timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command[0], command.slice(1), { stdio: ["pipe", "pipe", "pipe"], env: childEnv(env), shell: false });
    } catch (err) {
      reject(err);
      return;
    }
    let done = false;
    let buf = "";
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout.removeAllListeners();
      stopChild(child);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`MCP 응답 시간 초과(${timeoutMs}ms)`)), timeoutMs);
    const send = msg => {
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      } catch (err) {
        finish(err);
      }
    };

    child.on("error", err => finish(err));
    child.on("close", code => finish(new Error(`MCP 서버가 응답 전에 종료됨(code ${code})`)));
    child.stdin.on("error", err => finish(err));
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          finish(new Error("MCP 서버가 JSON이 아닌 줄을 보냈습니다."));
          return;
        }
        // null·숫자·배열 같은 객체가 아닌 JSON 줄. 여기서 던지면 이벤트 리스너 밖으로 새어 호스트가 죽는다.
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
          finish(new Error("MCP 서버가 JSON-RPC 객체가 아닌 줄을 보냈습니다."));
          return;
        }
        if (msg.id === 1) {
          if (msg.error) {
            finish(new Error(`initialize 실패: ${msg.error.message ?? "unknown"}`));
            return;
          }
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: toolName, arguments: args } });
        } else if (msg.id === 2) {
          if (msg.error) {
            finish(new Error(`tools/call 실패: ${msg.error.message ?? "unknown"}`));
            return;
          }
          const result = msg.result && typeof msg.result === "object" ? msg.result : null;
          if (!result) {
            finish(new Error("tools/call 응답에 result 객체가 없습니다."));
            return;
          }
          const content = Array.isArray(result.content) ? result.content : [];
          const text = content.filter(c => c?.type === "text" && typeof c.text === "string").map(c => c.text).join("\n");
          finish(null, { isError: result.isError === true, text });
          return;
        }
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "k12-curriculum-taxonomy", version: "1.0.0" } }
    });
  });
}

function compact(s) {
  return String(s ?? "").normalize("NFC").replace(/\s+/g, "");
}

function sameText(a, b) {
  return compact(a) !== "" && compact(a) === compact(b);
}

/** 외부 레코드 하나를 이 저장소의 공식 항목에 잇는다. 코드가 정확히 같을 때만. */
export function mapExternalRecord(record, source, store = loadOfficial()) {
  const externalCode = typeof record?.code === "string" ? record.code : null;
  const externalSubject = record?.subjectKorean ?? record?.subject ?? null;
  const externalText = record?.officialText ?? null;
  const base = {
    externalCode,
    externalSubject,
    externalGradeBand: record?.gradeBand ?? null,
    externalEdition: record?.edition ?? null,
    externalText
  };
  if (!source.mapsToOfficial) {
    return { ...base, mapping: "external-unmapped", reason: source.unmappedReason, official: [] };
  }
  if (!externalCode) {
    return { ...base, mapping: "external-unmapped", reason: "외부 레코드에 성취기준 코드가 없습니다.", official: [] };
  }
  let hits = getByCode(normalizeOfficialCode(externalCode), store);
  if (hits.length === 0) {
    return { ...base, mapping: "external-unmapped", reason: "이 저장소의 2022 개정(제2022-33호) 성취기준에 같은 코드가 없습니다.", official: [] };
  }
  // 원문에서 두 과목이 같은 코드를 쓰는 경우(12스문·12심독): 과목명이 같은 쪽만 남긴다.
  let ambiguous = false;
  if (hits.length > 1) {
    const want = compact(externalSubject);
    const narrowed = want ? hits.filter(s => compact(s.course) === want || compact(s.subject) === want) : [];
    if (narrowed.length > 0) hits = narrowed;
    ambiguous = hits.length > 1;
  }
  return {
    ...base,
    mapping: "exact-code",
    ambiguous,
    official: hits.map(s => ({
      id: s.id,
      code: s.code,
      subject: s.subject,
      course: s.course,
      gradeBand: s.gradeBand,
      text: s.text,
      textMatchesExternal: sameText(s.text, externalText)
    }))
  };
}

function parsePayload(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 외부 학습 지도 조회 클라이언트.
 * @param {{ env?: object, store?: object, pins?: object[], call?: typeof callMcpTool }} [opts]
 */
export function createLearningMapClient({ env = process.env, store, pins, call = callMcpTool } = {}) {
  const config = resolveLearningMapConfig(env);
  const pinList = pins ?? loadSourcePins();

  function sourceInfo(key) {
    const source = LEARNING_MAP_SOURCES[key];
    if (!source) throw new Error(`알 수 없는 외부 소스: ${key}`);
    const pin = pinList.find(p => p.repo === source.repo) ?? null;
    return { source, cfg: config.sources[key], pin: pin ? { repo: pin.repo, commit: pin.commit } : null };
  }

  function envelope(source, pin, extra) {
    return { source: source.key, repo: source.repo, pin, ...extra };
  }

  async function invoke(key, toolName, args) {
    const { source, cfg, pin } = sourceInfo(key);
    if (!cfg.command) {
      return { source, pin, result: envelope(source, pin, { enabled: false, status: cfg.error ? "config-error" : "disabled", error: cfg.error ?? undefined }) };
    }
    let reply;
    try {
      reply = await call(cfg.command, toolName, args, { timeoutMs: config.timeoutMs, env });
    } catch (err) {
      return { source, pin, result: envelope(source, pin, { enabled: true, status: "error", error: String(err?.message ?? err) }) };
    }
    if (reply.isError) {
      return { source, pin, result: envelope(source, pin, { enabled: true, status: "tool-error", error: reply.text.slice(0, 500) }) };
    }
    const payload = parsePayload(reply.text);
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      return { source, pin, result: envelope(source, pin, { enabled: true, status: "error", error: "외부 응답을 JSON으로 읽지 못했습니다." }) };
    }
    return { source, pin, payload };
  }

  return {
    config,

    isEnabled(key) {
      return Boolean(sourceInfo(key).cfg.command);
    },

    /**
     * 외부 서버의 get_standard로 코드를 조회하고 공식 항목에 잇는다.
     * 실패하면 records는 빈 배열이고 status에 이유가 있다.
     */
    async lookupStandard(key, code, { subject } = {}) {
      const query = { code, ...(subject ? { subject } : {}) };
      const out = await invoke(key, "get_standard", query);
      if (out.result) return { ...out.result, query, records: [] };
      const raw = Array.isArray(out.payload.results) ? out.payload.results : [out.payload];
      const official = store ?? loadOfficial();
      const records = raw.map(r => mapExternalRecord(r, out.source, official));
      return envelope(out.source, out.pin, { enabled: true, status: "ok", query, records });
    },

    /**
     * 중→고 전이(외부 모델의 권장 배치)를 조회한다. 중등 서버에만 있다.
     * 질의 코드의 공식 대응(official)과 권장 배치(recommendedPlacement)를 나눠 돌려준다.
     */
    async lookupTransitions(code) {
      const query = { standardCode: code };
      const out = await invoke("secondary", "get_transitions", query);
      // 꺼져 있거나 실패하면 공식 데이터도 읽지 않는다(lookupStandard와 같은 모양: 빈 결과).
      if (out.result) return { ...out.result, query, official: null, recommendedPlacement: null };
      const official = mapExternalRecord({ code }, LEARNING_MAP_SOURCES.secondary, store ?? loadOfficial());
      return envelope(out.source, out.pin, {
        enabled: true,
        status: "ok",
        query,
        official,
        recommendedPlacement: {
          basis: "external-model",
          binding: false,
          note: "외부 학습 지도 서버의 권장 연계입니다. 고시 성취기준이 아니며 학교의 이수 제약도 아닙니다.",
          asFrom: Array.isArray(out.payload.asFrom) ? out.payload.asFrom : [],
          asTo: Array.isArray(out.payload.asTo) ? out.payload.asTo : []
        }
      });
    }
  };
}
