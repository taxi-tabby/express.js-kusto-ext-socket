# Socket 익스텐션 설계

날짜: 2026-12-24
상태: 승인, 구현 완료

## 목적

Express.js-Kusto 프로젝트에서 코어를 수정하지 않고, 일반 라우트와 같은 방식으로 웹소켓을 쓴다.
파일 경로가 곧 소켓 주소이고, 기존 `WITH()` 인증 미들웨어가 소켓에도 그대로 적용된다.

## 사용 모습

```ts
// src/app/extensions/socket.ts
import { socket } from '@expressjs-kusto/socket';
export default socket({ origins: ['https://example.com'] });

// src/app/routes/rooms/[id]/route.ts
router.WITH('authJwtRequired').WS({
    open(client, req) { client.join(`room:${req.params.id}`); },
    message(client, data) { client.to('room:1').send(data); },
    close(client, code) {},
});
```

활성화 파일의 `declare module` 로 `ExpressRouter` 에 `WS` 타입을 더한다(React 익스텐션과 같은 방식).

## 접근 방식

| 방식 | 장단점 |
|---|---|
| **A. 연결 요청을 Express 앱에 통과 (추천)** | `WITH()`·디렉터리 미들웨어·`req.params`·`req.kusto` 가 모두 동작한다. 응답 객체를 직접 연결해야 한다. |
| B. 별도 경로 표 + `authorize` 콜백 | 구현은 단순하지만 기존 인증이 적용되지 않아 보호를 빠뜨리기 쉽다. |
| C. Socket.IO | 재연결과 폴백이 포함되지만 전용 클라이언트가 필요하고 파일 라우팅과 맞지 않는다. |

웹소켓 라이브러리는 `ws` 8 을 쓴다.

## 코어 0.2.11 에서 확인한 사실 (임시 검증 코드)

- `onInit` 에서 `app.listen` 을 감싸면 코어 수정 없이 HTTP 서버를 얻는다.
- `WITH()` 인증을 통과하면 연결되고, 실패하면 연결 전에 401 이 온다. `[id]` 파라미터, 쿼리, `req.kusto` 도 동작한다.
- 등록되지 않은 주소는 404 로 거절된다.
- 소켓이 열려 있으면 `Application.stop()` 이 5초 뒤에도 끝나지 않았다. `server.close` 를 감싸 소켓을 먼저 닫으면
  15ms 안에 끝났고, 클라이언트는 코드 1001 을 받았다.
- 같은 주소에 `GET` 을 먼저 선언하면 연결 요청에 `GET` 이 응답한다.
- `WITH('auth').WS()` 뒤에 같은 주소의 `GET` 을 두면 그 `GET` 에도 인증이 걸린다.
- 라우터 메서드가 호출되는 시점의 `ctx.basePath` 는 빈 문자열이다. 주소는 요청에서 읽어야 한다.

## 동작

- **라우트:** `WS(handlers, options?)`, `WS('/live', handlers, options?)`.
- **주소 규칙:** 한 주소에는 `WS` 와 `GET` 중 하나만 둔다. 함께 필요하면 `WS('/live', ...)` 처럼 나눈다.
  일반 HTTP 핸들러가 연결 요청에 응답하면 원인을 알리는 경고를 남긴다.
- **클라이언트:** `send`(객체는 JSON), `join`, `leave`, `to(room).send`(자신 제외), `close`, `data`(연결별 저장소), 원본 `ws`.
- **서버 전송:** 익스텐션 객체의 `to(room).send`, `broadcast`. 일반 HTTP 라우트에서도 쓸 수 있다.
- **Origin:** 기본은 같은 출처만 허용한다. `Origin` 헤더가 없는 비브라우저 클라이언트는 허용하고, 추가 출처는 `origins` 로 지정한다.
- **하트비트:** 30초마다 ping 을 보내고 다음 주기까지 응답이 없으면 끊는다.
- **제한:** 메시지 최대 크기 기본 1 MiB. 전송 대기량이 상한(기본 1 MiB)을 넘은 연결은 끊는다.
- **오류:** 핸들러의 예외와 Promise 거절은 로그로 남기고 해당 연결만 1011 로 닫는다. 프로세스는 유지한다.
- **종료:** `server.close` 시 새 연결을 거절하고 1001 로 닫은 뒤, 5초 안에 닫히지 않은 연결은 강제로 끊는다.

## 범위 밖

여러 서버 사이의 룸 공유(Redis), 브라우저용 클라이언트, 재연결, SSE, 코어 변경, npm 배포.
룸은 단일 프로세스 안에서만 동작한다는 점을 README 에 적는다.

## 테스트

실제 HTTP 서버와 `ws` 클라이언트로 인증 성공·실패, 404, 파라미터, Origin, 룸, 하트비트, 크기 제한,
핸들러 오류, 종료를 확인한다. Express 4 와 5 에서 모두 실행하고, 마지막에 실제 코어에서 한 번 더 확인한다.

## 구현자가 정할 것

내부 파일 구성, 로그 문구, 세부 타입 이름.
