# @expressjs-kusto/socket

WebSocket routes for the [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto) framework.
The file path is the address, and the middleware and `WITH()` guards of your HTTP routes work for sockets too.
Rooms, broadcast, heartbeat, an Origin check and a clean shutdown are included. No changes to framework core.

## Setup

Requires an Express.js-Kusto project with the extension system (`src/app/extensions/`) and Node.js 20 or later.

```bash
npm install @expressjs-kusto/socket
```

### 1. Activate the extension

```typescript
// src/app/extensions/socket.ts
import { socket } from '@expressjs-kusto/socket';
import type { SocketHandlers, SocketRouteOptions } from '@expressjs-kusto/socket';

declare module '@lib/http/routing/expressRouter' {
    interface ExpressRouter {
        WS(handlers: SocketHandlers, options?: SocketRouteOptions): this;
        WS(path: string, handlers: SocketHandlers, options?: SocketRouteOptions): this;
    }
}

export default socket();
```

The `declare module` block tells TypeScript about `router.WS`. If you prefer, this line at the top of the file
replaces it: `/// <reference types="@expressjs-kusto/socket/augment" />`

### 2. Add a route

```typescript
// src/app/routes/rooms/[id]/route.ts  ->  ws://localhost:3000/rooms/7
import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.WITH('authJwtRequired').WS({
    open(client, req) {
        client.join(`room:${req.params.id}`);
    },
    message(client, data) {
        for (const room of client.rooms) client.to(room).send(data);
    },
    close(client) {
        for (const room of client.rooms) client.to(room).send('someone left');
    },
});

export default router.build();
```

### 3. Send from anywhere

Import the activation file to reach the clients from an ordinary route or a service.

```typescript
// src/app/routes/orders/route.ts
import { ExpressRouter } from '@lib/http/routing/expressRouter';
import sockets from '@app/extensions/socket';

const router = new ExpressRouter();

router.POST((req, res) => {
    sockets.to('room:7').send({ type: 'order', order: req.body });
    res.json({ listeners: sockets.clientCount });
});

export default router.build();
```

## One address, one kind

**`WS` and `GET` cannot share an address.** A WebSocket starts as an HTTP `GET`, so whichever is declared first
answers it. Give the socket its own path instead:

```typescript
// src/app/routes/chat/route.ts
import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET((req, res) => { res.render('chat'); });              // GET /chat
router.WS('/live', { open: (client) => client.send('hello') }); // ws  /chat/live

export default router.build();
```

If an HTTP handler answers a WebSocket request, the log names the address. An ordinary `GET` to a `WS` address
is not for this extension and goes on to the next route, usually a 404.

## Who may connect

The request passes through your app before the connection opens: directory middleware, `WITH()`, `req.params`,
`req.query` and `req.kusto` work as they do for `GET`. A middleware that answers, for example with 401, refuses
the connection.

- **Browsers cannot add headers to a WebSocket**, so a guard that reads `Authorization` always refuses them.
  They do send cookies. Without cookies, let the page fetch a token and pass it in the query string. Make it
  short-lived, because query strings end up in logs.
- **A page cannot read why it was refused.** Browsers report every refusal as `onclose` with code 1006 and show
  the status only in the network tab. If the page has to know, let the connection open and end it in `open` with
  a code of your own, such as `client.close(4401, 'please log in')`. Rooms and broadcasts do not reach a client
  before its `open` has finished.
- **The guard runs once, on connecting.** The socket stays open when the token expires or the user logs out.
  End it yourself with `client.close(4001, 'session ended')`.
- **Other websites are refused.** Browsers can send your users' cookies along with a WebSocket that another site
  opens, and they apply no CORS to it. So the extension compares the `Origin` header with the address that was
  asked for and answers 403 if they differ. A page that was loaded without TLS counts as another site when the
  server knows that the WebSocket uses TLS. List further sites of yours in `origins`. Clients without that header,
  which are not browsers, are allowed: your guard decides about them.

The framework's CORS middleware also sees these requests and may log `CORS blocked`. It does not stop a
WebSocket; add the site to `CORS_WHITELIST` to silence it.

## API

### `socket(options?)`

| Option | Default | Meaning |
|---|---|---|
| `origins` | `[]` | Further sites whose pages may connect, such as `['https://example.com']`. `'*'` allows every site. |
| `heartbeatInterval` | `30000` | How often to ping, in ms. A client that stays silent until the next ping is cut. |
| `maxPayload` | `1048576` | Largest message a client may send, in bytes. A larger one closes its connection with 1009. |
| `maxBuffered` | `1048576` | A client with more bytes than this waiting to be sent is cut on the next `send`. Set it above your largest message. |
| `closeTimeout` | `5000` | How long a client may take to confirm that the connection closes, in ms, before it is cut. |
| `handshakeTimeout` | `10000` | How long middleware may take before the connection is refused with 503, in ms. |

`0` turns off `heartbeatInterval`, `maxPayload`, `maxBuffered` and `handshakeTimeout`.

The returned object is what you export and import:

| Member | Meaning |
|---|---|
| `to(room).send(data)` | Send to everyone in a room. |
| `broadcast(data)` | Send to every client. |
| `clientCount` | Number of connected clients. |

### `router.WS(handlers, options?)` and `router.WS(path, handlers, options?)`

| Handler | Called |
|---|---|
| `open(client, req)` | When the connection is open. Until a returned promise settles, the client's messages wait, and so do rooms and broadcasts for it. |
| `message(client, data)` | For each message. `data` is a string, or a `Buffer` for binary messages. |
| `close(client, code, reason)` | Once, when the connection is gone and `open` has settled. |

All of them are optional, but there has to be one, and all may be async. If one throws or rejects, the error is
logged and only that connection is closed, with 1011. `options.summary` is the text shown in the API docs.

Async `message` handlers do not wait for each other. If the order matters to you, queue the work yourself.

### `client`

| Member | Meaning |
|---|---|
| `send(data)` | Send to this client. Returns `false` if the connection is closing or was cut for being too slow. |
| `join(room)`, `leave(room)`, `rooms` | Rooms are plain names and need no setup. A client whose connection has ended receives nothing more, but `rooms` keeps the names for your handlers. |
| `to(room).send(data)` | Send to everyone in a room except this client. |
| `close(code?, reason?)` | Close the connection. `code` is 1000 (default) or 3000-4999. |
| `data` | Free storage for this connection. |
| `ws` | The underlying [`ws`](https://github.com/websockets/ws) socket. |

Every `send` takes strings and binary data as they are and turns anything else into JSON.

## Good to know

**Rooms live in one process.** With several processes or servers, `to()` and `broadcast()` reach only the
clients that are connected to the process that calls them.

**Clients do not reconnect on their own.** Reconnect in your page when `onclose` fires, for example after a deploy.

**One WebSocket library per server.** This extension answers every WebSocket request that reaches the server.
Another library, such as Socket.IO, needs a port of its own.

**Stopping the server.** `app.stop()` and `app.drain()` accept no new connections, close the open ones with 1001
and cut whatever is left after `closeTimeout`. They do not wait for your handlers, and `stop()` disconnects the
database.

With core 0.7.0 and version 0.2.0 of this extension, or later ones, there is nothing to add if your `src/index.ts` calls
`app.shutdown()` when it gets a stop signal, as in every project created since then. It waits for your `message` and `close` handlers, together with the running requests and all other extensions, and
disconnects the database last. In development (`NODE_ENV=development`) that file ends at once instead.

If `src/index.ts` was made by an older core, first update this extension to 0.2.0 or later, then replace its shutdown function, or add
[the current one](https://github.com/taxi-tabby/express.js-kusto/blob/main/docs/01-core-architecture.md#서버-수명-keep-alive-와-종료-드레인).

Core 0.6 and earlier has no `app.shutdown()`, and version 0.1.0 of this extension does not take part in it. With either
of them, add this to the end of `src/index.ts`:

```typescript
async function shutdown(): Promise<void> {
    const { default: sockets } = await import('./app/extensions/socket');
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    await app.drain();
    while (sockets.clientCount > 0) await wait(100);
    await wait(1000); // for async `close` handlers that still need the database
    await app.stop();
    process.exit(0);
}
process.on('SIGTERM', shutdown);
```

Have only one such function. If there are two, the faster one ends the process while the other still waits. With the
schedule or queue extension as well, take
[the function for all of them](https://github.com/taxi-tabby/express.js-kusto-ext-queue#older-versions).

## Behind a proxy

The proxy has to pass on the upgrade and the original host. For nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
}

# Outside of the server block:
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
```

If the proxy cannot keep `Host`, let it send `X-Forwarded-Host`. `X-Forwarded-Proto` tells the server that the client
uses TLS. Both count only while the app trusts the proxy (`TRUST_PROXY`). Keep `heartbeatInterval` below the proxy's
idle timeout, which is 60 seconds in nginx.

## When a connection is refused

| Status | Reason |
|---|---|
| 200 | An HTTP handler has this address. The log names it. |
| 400 or 405 | The request is no valid WebSocket handshake, for example because a proxy dropped some of its headers. |
| 403 without a body | The page belongs to another site, or a proxy changed `Host`. The log shows both. |
| 404 | There is no `WS` at this address, or a proxy dropped the `Upgrade` header. |
| 503 | Middleware took longer than `handshakeTimeout`, or the server is stopping. |
| Any other, such as 401 | Your middleware answered. |

## Development

```bash
npm test            # against Express 4 and 5
npm run typecheck
npm run build
```

## Related

- [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto) — the framework
- [@expressjs-kusto/queue](https://github.com/taxi-tabby/express.js-kusto-ext-queue) — background tasks
- [@expressjs-kusto/react](https://github.com/taxi-tabby/express.js-kusto-ext-react) — React rendering extension

## License

MIT
