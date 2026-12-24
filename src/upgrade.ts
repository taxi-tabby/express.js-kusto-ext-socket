import { STATUS_CODES, ServerResponse } from 'http';
import type { IncomingMessage, Server } from 'http';
import type { Socket } from 'net';
import type { Express, Request, Response } from 'express';
import { WebSocketServer } from 'ws';
import type { ServerOptions, WebSocket } from 'ws';
import { isOriginAllowed, requestAddress } from './origin';
import type { AllowedOrigins } from './origin';
import type { KustoLog } from './types';

export interface UpgradeOptions {
    origins: AllowedOrigins;
    maxPayload: number;
    closeTimeout: number;
    handshakeTimeout: number;
}

/** Opens the connection and hands it over. Does nothing if it is too late for that. */
type Accept = (open: (ws: WebSocket) => void) => void;

const handshakes = new WeakMap<IncomingMessage, Accept>();

/** How a `WS()` route accepts this request, or `undefined` if it is an ordinary HTTP request. */
export function handshakeOf(req: IncomingMessage): Accept | undefined {
    return handshakes.get(req);
}

/**
 * Send the WebSocket handshakes of `server` through `app`, so that middleware, params and 404 work as
 * for any other request. A `WS()` route accepts them through `handshakeOf`.
 */
export function attachServer(server: Server, app: Express, options: UpgradeOptions, log: KustoLog): void {
    const { origins, maxPayload, closeTimeout, handshakeTimeout } = options;
    const wss = new WebSocketServer({ noServer: true, maxPayload, closeTimeout } as ServerOptions);
    const sockets = new Set<Socket>();
    const pending = new Set<() => void>();
    const warn = limitedWarn(log);
    let closing = false;

    // Newer versions of Node ask which upgrades are wanted and serve the others as ordinary requests.
    if ('shouldUpgradeCallback' in server) server.shouldUpgradeCallback = isWebSocket;

    server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
        // Node has removed its own listener. Without one, a connection reset would end the process.
        socket.on('error', ignore);
        if (!isWebSocket(req)) return whenFree(req, handshakeTimeout, () => serveAsHttp(server, req, socket, head));

        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        whenFree(req, handshakeTimeout, () => {
            if (closing) return refuse(socket, 503);
            if (req.method !== 'GET') return refuse(socket, 405, 'Allow: GET\r\n');
            if (hasBody(req)) return refuse(socket, 400);
            if (!isOriginAllowed(req, app, origins)) {
                const { secure, host } = requestAddress(req, app);
                warn(`[kusto-socket] Refused a WebSocket from ${req.headers.origin}, because this server was addressed as '${secure ? 'https://' : ''}${host}'. `
                    + 'Add the site to `origins` if it is yours. Behind a proxy, check that it passes the Host header on.');
                return refuse(socket, 403);
            }
            passThroughApp(req, socket, head);
        });
    });

    function passThroughApp(req: IncomingMessage, socket: Socket, head: Buffer): void {
        const path = req.url!.split('?')[0];
        const res = new ServerResponse(req);
        res.shouldKeepAlive = false;
        res.assignSocket(socket);

        const release = lookAfter(socket, res);
        let settled = false;
        /** Every handshake ends here, once: answered over HTTP, abandoned, refused or accepted. */
        const settle = () => {
            settled = true;
            clearTimeout(timer);
            pending.delete(giveUp);
            release();
            res.off('finish', onAnswered);
            socket.off('close', settle);
            // Lets `req` emit 'close', as it does after any other request.
            if (req.complete) req.resume();
            if (res.headersSent && res.statusCode >= 200 && res.statusCode < 300) {
                warn(`[kusto-socket] An HTTP handler answered the WebSocket request for ${path}. An address can have WS or GET, not both.`);
            }
        };

        const onAnswered = () => {
            settle();
            socket.destroySoon();
        };
        res.on('finish', onAnswered);
        socket.on('close', settle);

        /** Report the outcome to whoever watches the response, like the request log. */
        const conclude = (status: number) => {
            res.statusCode = status;
            res.emit('finish');
            // This is how Node ends a response. After `res.destroy()` newer versions emit 'close' a second time.
            res.destroyed = true;
            res.emit('close');
        };

        const giveUp = () => {
            if (res.headersSent) return socket.destroySoon();
            settle();
            // Answered past `res`, because a middleware that wakes up later may still use it.
            res.detachSocket(socket);
            refuse(socket, 503);
            conclude(503);
        };
        pending.add(giveUp);
        const timer = handshakeTimeout > 0 ? setTimeout(() => {
            if (!res.headersSent) warn(`[kusto-socket] The middleware of ${path} neither answered nor called next() within ${handshakeTimeout} ms.`);
            giveUp();
        }, handshakeTimeout) : undefined;

        handshakes.set(req, (open) => {
            // The client is gone or hanging up, or a middleware has answered and called next() nevertheless.
            if (settled || res.headersSent || !socket.writable) return;
            settle();
            res.detachSocket(socket);
            let opened: WebSocket | undefined;
            wss.handleUpgrade(req, socket, head, (ws) => { opened = ws; });
            conclude(opened ? 101 : 400);
            if (opened) open(opened);
        });

        app(req as Request, res as Response);
    }

    // Cookies set by middleware, for example for a renewed session, would otherwise be lost.
    wss.on('headers', (headers, req) => {
        const cookies = (req as Request).res?.getHeader('Set-Cookie') ?? [];
        headers.push(...[cookies].flat().map((cookie) => `Set-Cookie: ${cookie}`));
    });

    // A server is closed only when its last connection is, and an open WebSocket would not end on its own.
    const close = server.close;
    server.close = (callback) => {
        closing = true;
        pending.forEach((giveUp) => giveUp());
        wss.clients.forEach((ws) => ws.close(1001));
        const cut = setTimeout(() => sockets.forEach((socket) => socket.destroy()), closeTimeout);
        server.once('close', () => clearTimeout(cut));
        return close.call(server, callback);
    };
}

function isWebSocket(req: IncomingMessage): boolean {
    return req.headers.upgrade?.toLowerCase() === 'websocket';
}

function hasBody(req: IncomingMessage): boolean {
    return req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) !== 0;
}

/**
 * Keep an HTTP answer going, and hang up when the client does. Node does this for ordinary requests, but
 * lets go of the socket as soon as the client asks for an upgrade. Returns how to stop.
 */
function lookAfter(socket: Socket, res: ServerResponse): () => void {
    const onDrain = () => res.emit('drain');
    const onEnd = () => socket.destroySoon();
    socket.on('drain', onDrain).on('end', onEnd);
    return () => {
        socket.off('drain', onDrain).off('end', onEnd);
    };
}

/**
 * Run once the requests that the client sent before `req` have been answered. If nothing happens on the
 * socket for `timeout` ms it is cut, because unread data can hide that the client has left.
 */
function whenFree(req: IncomingMessage, timeout: number, run: () => void): void {
    // Not what the 'upgrade' listener receives: while a body is on its way, that is a wrapper since Node 26,
    // and earlier requests cannot be seen on it.
    const { socket } = req;
    const earlier: ServerResponse | null | undefined = (socket as any)._httpMessage;
    if (!earlier) {
        if (socket.writable) run();
        return;
    }
    const release = lookAfter(socket, earlier);
    const hangUp = () => socket.destroy();
    socket.setTimeout(timeout, hangUp);
    earlier.once('close', () => {
        release();
        socket.setTimeout(0, hangUp);
        if (!socket.destroyed) return whenFree(req, timeout, run);
        // Node tells only the response now that its client has left. Many handlers listen to the request.
        earlier.req.destroy();
    });
}

/** Answer without the app and hang up. */
function refuse(socket: Socket, status: number, headers = ''): void {
    socket.once('finish', () => socket.destroy());
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n${headers}\r\n`);
}

/**
 * Older versions of Node stop reading any request that offers an upgrade, such as h2c, and leave it to
 * the 'upgrade' listener. Put it back without the offer, so that Node serves it as an ordinary request.
 */
function serveAsHttp(server: Server, req: IncomingMessage, socket: Socket, head: Buffer): void {
    // Node drops headers above this number. If the length of the body was among them, the body would pass
    // for the next request, and a client could slip requests past a proxy that way.
    const kept = server.maxHeadersCount ?? 1000;
    if (kept > 0 && req.rawHeaders.length >= kept * 2) return refuse(socket, 431);

    const isOffer = (name: string) => /^\s*(upgrade|http2-settings)\s*$/i.test(name);
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        let value = req.rawHeaders[i + 1];
        if (isOffer(name)) continue;
        if (name.toLowerCase() === 'connection') value = value.split(',').filter((token) => !isOffer(token)).join(',');
        lines.push(`${name}: ${value}`);
    }
    socket.off('error', ignore);
    socket.unshift(Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'), head]));
    server.emit('connection', socket);
}

/** Warn about each problem once an hour. Limited, because the messages contain text that clients choose. */
function limitedWarn(log: KustoLog): (message: string) => void {
    const seen = new Set<string>();
    let since = 0;
    return (message) => {
        if (Date.now() - since > 3_600_000) {
            since = Date.now();
            seen.clear();
        }
        if (seen.has(message) || seen.size >= 100) return;
        seen.add(message);
        log.Warn(message);
    };
}

function ignore(): void {}
