# 외부 학습 지도 MCP 서버 조회 (선택 기능)

`src/adapters/learning-map-mcp.mjs`는 다른 사람이 만든 학습 지도 MCP 서버 두 개를 **실행 시점에만** 불러
조회합니다. 기본으로 꺼져 있고, 켜지 않으면 외부 프로세스도 네트워크도 쓰지 않습니다.

| 소스 키 | 저장소 | 범위 | 이 저장소 코드에 잇기 |
|---|---|---|---|
| `secondary` | [raphysicst-create/korean-secondary-learning-map-mcp](https://github.com/raphysicst-create/korean-secondary-learning-map-mcp) | 중·고 보통교과 성취기준, 중→고 전이, 선수관계 | 코드가 정확히 같을 때만 |
| `special-education` | [raphysicst-create/korean-special-education-learning-map-mcp](https://github.com/raphysicst-create/korean-special-education-learning-map-mcp) | 특수교육 기본 교육과정·전문 교과(고시 제2022-34호, 제2026-2호 일부개정 반영) | 잇지 않음 |

## 라이선스 제약: 복사하지 않고 조회만

- 두 저장소는 GitHub 라이선스 판정이 **NOASSERTION**입니다. LICENSE 파일이 MIT 본문 앞에 별도 문단을
  덧붙인 형태라 GitHub가 SPDX를 정하지 못합니다.
- 그래서 이 저장소는 두 저장소의 **데이터와 코드를 한 줄도 복사하지 않습니다.** 사용자가 자기 컴퓨터에
  설치한 서버를 띄워 묻고, 받은 응답은 호출한 쪽에 돌려줄 뿐 파일로 저장하지 않습니다.
- 응답을 모아 이 저장소나 다른 공개 저장소에 커밋하면 이 원칙을 깨는 것입니다. 그렇게 하려면 먼저
  권리자에게 이용 조건을 확인하세요. 이 설명은 법률 자문이 아닙니다.
- 테스트는 직접 지어낸 가짜 레코드(`tests/fixtures/fake-learning-map-mcp.mjs`, 문장에 "가짜" 표시)만 씁니다.

## 판 고정: `data/external/source-pins.json`

어느 판을 기준으로 이 어댑터를 만들었는지 커밋 sha와 그 커밋의 파일 sha256(LICENSE, package.json,
`data/kr/manifest.json`, `src/server.mjs`)으로 적어 둡니다. 해시만 있고 파일 내용은 없습니다.
조회 결과의 `pin`에 이 커밋이 붙습니다. 외부 원천을 sha로 고정하고, 공식 성취기준과 권장 배치를
나눈다는 생각은 [DECK6/korean-k12-ai-curriculum](https://github.com/DECK6/korean-k12-ai-curriculum)의
`data/source-pins.json`에서 빌려 왔습니다(코드·데이터는 가져오지 않음).

어댑터는 실행 중인 서버가 고정한 커밋과 같은 판인지 **확인하지 않습니다**. 같은 판을 쓰려면 고정한
커밋을 직접 받아 실행하세요. npm에 올라온 판은 고정 커밋과 다를 수 있습니다(2026-12-01 기준
중등 서버 npm 최신은 0.3.0, 고정 커밋은 0.4.0).

## 켜는 방법

환경 변수에 실행 명령을 **문자열 JSON 배열**로 넣습니다. 셸 문자열은 받지 않습니다.

```bash
# 고정 커밋을 받아 로컬에서 실행 (권장)
git clone https://github.com/raphysicst-create/korean-secondary-learning-map-mcp.git ~/src/ksl-mcp
git -C ~/src/ksl-mcp checkout 5f84cc5aa012bde62c7e3dab622992ef4560b491
(cd ~/src/ksl-mcp && npm ci)
export K12_LEARNING_MAP_SECONDARY_CMD='["node","/Users/<나>/src/ksl-mcp/src/cli.mjs"]'

# 특수교육 서버
export K12_LEARNING_MAP_SPECIAL_CMD='["npx","-y","korean-special-education-learning-map-mcp@0.2.0"]'

# 선택: 응답 대기 시간(밀리초, 기본 10000, 100~60000 범위로 자름)
export K12_LEARNING_MAP_TIMEOUT_MS=30000
```

- 외부 프로세스에는 `PATH`, `HOME` 등 실행에 필요한 몇 개 변수만 넘기고, 토큰·키가 담긴 나머지 환경
  변수는 넘기지 않습니다.
- 두 서버 모두 stdio MCP 서버라 원격 주소(HTTP 엔드포인트)는 지원하지 않습니다.
- 유료 API, 학생 데이터는 쓰지 않습니다. 질의는 성취기준 코드뿐입니다.

## 쓰는 법

```js
import { createLearningMapClient } from "./src/adapters/learning-map-mcp.mjs";

const client = createLearningMapClient();           // process.env를 읽는다
const r = await client.lookupStandard("secondary", "[9과01-01]");
// r.status: "disabled" | "config-error" | "ok" | "tool-error" | "error"
// r.records[i].mapping: "exact-code" | "external-unmapped"
// r.records[i].official: standards.json의 공식 항목(정확히 같은 코드일 때만)

const t = await client.lookupTransitions("[9과01-01]");
// t.official: 질의 코드의 공식 대응(꺼져 있거나 실패하면 null)
// t.recommendedPlacement: 외부 서버의 중→고 전이(binding: false, basis: "external-model")
```

### 잇는 규칙

- 외부 코드와 `data/kr-2022/standards.json`의 `code`가 **정확히 같을 때만** `exact-code`로 잇습니다.
  비슷한 코드를 추정하거나 새 코드를 만들지 않습니다. 같은 코드가 없으면 `external-unmapped`로
  외부 값을 그대로 돌려줍니다.
- 원문에서 두 과목이 같은 코드를 쓰는 경우(`[12스문01-01]` 등)는 외부 과목명과 같은 쪽만 남기고,
  그래도 둘 이상이면 `ambiguous: true`를 붙입니다.
- 중등 서버의 별책 3·4는 제2026-1호 일부개정 반영본이고 이 저장소는 제2022-33호 원문입니다. 코드가
  같아도 문장이 다를 수 있어 `textMatchesExternal`로 문장 일치 여부(공백 무시)를 함께 줍니다.
  `official[].text`는 항상 이 저장소의 원문입니다.
- 특수교육 서버는 다른 고시(제2022-34호)라 코드 모양이 같아도 잇지 않고 모두 `external-unmapped`입니다.
- 서버가 없거나, 죽거나, 시간을 넘기거나, JSON이 아닌 응답을 주면 예외를 던지지 않고 `records: []`와
  `status`·`error`를 돌려줍니다. 시간을 넘긴 서버는 SIGTERM을 보내고, 1초 뒤에도 살아 있으면 SIGKILL로 끝냅니다.

### 공식 성취기준과 권장 배치

`official`(고시 원문 성취기준)과 `recommendedPlacement`(외부 서버의 전이·선후 관계)는 다른 필드입니다.
권장 배치는 외부 모델의 제안이며 고시 내용도, 학교의 이수 제약도 아닙니다. 2022 개정 교육과정 범위
밖의 판단에 쓰지 마세요.
