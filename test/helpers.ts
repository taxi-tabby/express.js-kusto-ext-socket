import type { IncomingHttpHeaders, Server } from 'http';
import { connect as connectTcp } from 'net';
import type { AddressInfo, Socket } from 'net';
import WebSocket from 'ws';
import { socket } from '../src';
import type { SocketExtension, SocketExtensionOptions } from '../src';

export const EXPRESS: [string, string][] = [['express 5', 'express'], ['express 4', 'express4']];

export const makeLog = () => ({ Info: jest.fn(), Warn: jest.fn(), Error: jest.fn(), Debug: jest.fn() });

export interface Harness {
    ext: SocketExtension;
    app: any;
    server: Server;
    port: number;
    log: ReturnType<typeof makeLog>;
    listen(): Promise<Server>;
}

const open: { servers: Set<Server>; sockets: Set<WebSocket> } = { servers: new Set(), sockets: new Set() };

/** Boot an app the way the framework does: onInit first, then routes, then app.listen. */
export async function boot(
    expressPkg: string,
    routes: (h: { app: any; express: any; mount(path: string): { WS(...a: any[]): void; router: any } }) => void,
    options: SocketExtensionOptions = {},
): Promise<Harness> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const express = require(expressPkg);
    const app = express();
    const log = makeLog();
    const ext = socket(options);
    await ext.onInit!({ app, config: {}, registerMiddleware: (m) => app.use(m), log });
    routes({
        app,
        express,
        mount(path) {
            const router = express.Router({ mergeParams: true });
            app.use(path, router);
            const ctx: any = { router, basePath: '', registerDocumentation: jest.fn() };
            return { router, WS: (...a: any[]) => ext.routerMethods!.WS(ctx, ...a) };
        },
    });
    const h: Harness = {
        ext, app, log, server: null as any, port: 0,
        listen: () => new Promise((resolve) => {
            const server: Server = app.listen(0, '127.0.0.1', () => {
                h.server = server;
                h.port = (server.address() as AddressInfo).port;
                open.servers.add(server);
                resolve(server);
            });
        }),
    };
    await h.listen();
    return h;
}

export async function cleanup(): Promise<void> {
    for (const s of open.sockets) s.terminate();
    open.sockets.clear();
    for (const s of open.servers) {
        s.closeAllConnections();
        await new Promise((r) => s.close(r));
    }
    open.servers.clear();
}

export interface TestClient { ws: WebSocket; next(): Promise<string>; closed: Promise<number>; all: string[]; headers: IncomingHttpHeaders }

/** Connect; resolves with a client, or rejects with `HTTP <status> <body>`. */
export function connect(h: Harness, path: string, opts: WebSocket.ClientOptions = {}): Promise<TestClient> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${h.port}${path}`, opts);
        open.sockets.add(ws);
        const all: string[] = [];
        const queue: string[] = [];
        const waiting: ((m: string) => void)[] = [];
        ws.on('message', (m) => {
            all.push(String(m));
            const w = waiting.shift();
            if (w) w(String(m)); else queue.push(String(m));
        });
        const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
        let headers: IncomingHttpHeaders;
        ws.on('upgrade', (res) => { headers = res.headers; });
        ws.on('unexpected-response', (_req, res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => reject(new Error(`HTTP ${res.statusCode} ${body}`)));
        });
        ws.on('error', reject);
        ws.on('open', () => resolve({
            ws, closed, all, headers,
            next: () => new Promise((r) => { const m = queue.shift(); if (m !== undefined) r(m); else waiting.push(r); }),
        }));
    });
}

/** The text of a valid handshake, for tests that need the bare TCP socket. */
export const handshake = (path: string, headers = '') => `GET ${path} HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n`
    + `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${headers}\r\n`;

export function tcp(h: Harness, text: string): Socket {
    const s = connectTcp(h.port, '127.0.0.1').on('error', () => {});
    s.write(text);
    return s;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until(check: () => boolean, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) throw new Error('condition not met in time');
        await sleep(5);
    }
}
