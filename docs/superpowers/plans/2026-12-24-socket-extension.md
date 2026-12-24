# Socket 익스텐션 구현 계획

**목표:** `router.WS(...)` 로 Express.js-Kusto 라우트에서 웹소켓을 쓴다.
**설계:** `docs/superpowers/specs/2026-12-24-socket-extension-design.md`
**실행 방식:** 한 세션에서 직접 구현하고, 마지막에 별도 검토를 받는다.

## 공통 조건

- Node >= 20, Express 4 와 5, 런타임 의존성은 `ws` 8 하나.
- 코어를 import 하지 않는다(구조적 타입만 사용).
- 기본값: 하트비트 30000ms, 메시지 1 MiB, 전송 대기 1 MiB, 종료 유예 5000ms, 연결 수락 제한 10000ms.

## 설계에 없지만 놓치기 쉬운 경우

1. `Upgrade: h2c` 를 보내는 일반 HTTP 요청(Java HttpClient 등) → 본문까지 평소처럼 처리한다.
2. 비동기 `open` 이 끝나기 전에 온 메시지 → `open` 이 끝난 뒤 순서대로 전달한다.
3. 이미 끊긴 클라이언트의 `join` → 무시한다(룸 메모리 누수 방지).
4. 인증 미들웨어가 응답하지 않음 → 제한 시간 뒤 503 으로 거절한다.
5. `stop()` 뒤 다시 `listen` → 새 서버에서 정상 동작한다.

## 작업

- [x] **1. 연결** `src/upgrade.ts`, `test/handshake.test.ts`: `attachServer(server, app, options, log)`, Origin 검사(`src/origin.ts`), 거절 응답, 위 1·4번.
- [x] **2. 메시지와 룸** `src/client.ts`, `test/messaging.test.ts`: `SocketClient`, `RoomHub`, 크기·대기량 제한, 핸들러 오류, 하트비트, 위 2·3번.
- [x] **3. 종료** `test/shutdown.test.ts`: `server.close` 감싸기, 1001, 강제 종료, 위 5번.
- [x] **4. 확장 객체** `src/socketExtension.ts`, `src/augment.ts`, `src/index.ts`: `socket(options)`, `WS` 등록, 타입 보강.
- [x] **5. 실제 코어 확인과 README.**

## 구현하면서 정한 것

- 새 Node(22.21, 24.9 이상)는 웹소켓이 아닌 `Upgrade` 를 `shouldUpgradeCallback` 으로 직접 처리하게 한다.
  요청 머리를 소켓에 되돌려 넣는 방식은 그 이전 버전에서만 쓴다.
- 앞선 요청의 응답이 끝나기 전에 온 연결 요청은 차례를 기다린다. Node 가 그 소켓을 더 돌보지 않으므로
  응답 전송과 끊김 처리를 대신한다. 이것이 없으면 소켓과 열린 파일이 남는다.
- 본문이 있는 연결 요청은 400 으로 거절하고, 미들웨어가 정한 쿠키는 101 응답에 함께 보낸다.
- 룸 메시지와 전체 전송은 받는 쪽의 `open` 이 끝날 때까지 기다린다. `open` 에서 거절할 클라이언트에게 새어 나가지
  않게 하려는 것이다.
- `close` 는 `open` 이 끝난 뒤 실행된다. 룸에서는 바로 빠지지만 `client.rooms` 의 이름은 남는다.
- TLS 로 들어온 요청임을 알 수 있으면, 호스트가 같아도 TLS 없이 열린 페이지는 다른 사이트로 본다.
- 헤더가 Node 의 한도를 넘는 h2c 요청은 431 로 거절한다. 잘린 목록을 되돌려 넣으면 본문이 다음 요청으로 읽힌다.
- 같은 경고는 한 시간에 한 번, 서로 다른 경고는 한 시간에 100개까지만 남긴다.
- 공개 타입이 참조하므로 `@types/ws` 도 의존성이다.
