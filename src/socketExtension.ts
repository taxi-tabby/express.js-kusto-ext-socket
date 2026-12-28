import type { Server } from 'http';
import { Connection, RoomHub } from './client';
import { parseOrigins } from './origin';
import type { KustoLog, SocketExtension, SocketExtensionOptions, SocketHandlers, SocketRouteOptions } from './types';
import { attachServer, handshakeOf } from './upgrade';

/** How long the close handlers of clients that had to be cut may take. The core waits 5 s longer than the grace. */
const CUT_SETTLE_MS = 2000;

/** Create the extension. Export the result as default from `src/app/extensions/socket.ts`. */
export function socket(options: SocketExtensionOptions = {}): SocketExtension {
    const upgradeOptions = {
        origins: parseOrigins(options.origins),
        maxPayload: readNumber(options, 'maxPayload', 1024 * 1024),
        closeTimeout: readNumber(options, 'closeTimeout', 5000),
        handshakeTimeout: readNumber(options, 'handshakeTimeout', 10_000),
    };
    const hub = new RoomHub(readNumber(options, 'heartbeatInterval', 30_000), readNumber(options, 'maxBuffered', 1024 * 1024));
    let log: KustoLog;

    return {
        name: '@expressjs-kusto/socket',

        onInit(ctx) {
            log = ctx.log;
            const { app } = ctx;
            // The framework gives extensions the app but not the server. This is where the server appears.
            const listen = app.listen as (...args: unknown[]) => Server;
            app.listen = (...args: unknown[]) => {
                const server = listen.apply(app, args);
                attachServer(server, app, upgradeOptions, log);
                return server;
            };
        },

        // The server closes the clients itself when it stops listening. What is left is to wait for the handlers.
        async onShutdown({ graceMs }) {
            if (await hub.idleWithin(graceMs)) return;
            // These have not answered yet. Their close handlers run only once they are gone.
            hub.clients.forEach((client) => client.ws.terminate());
            if (await hub.idleWithin(CUT_SETTLE_MS)) return;
            log.Warn(`[kusto-socket] Stopped although handlers were still running ${graceMs} ms after the server had stopped.`);
        },

        routerMethods: {
            WS(ctx, ...args) {
                const { path, handlers, summary } = readRoute(args);
                ctx.router.get(path, (req, _res, next) => {
                    const accept = handshakeOf(req);
                    if (!accept) return next();
                    accept((ws) => new Connection(ws, req, handlers, hub, log));
                });
                ctx.registerDocumentation('GET', path, {
                    summary,
                    description: 'WebSocket address. Connect with a WebSocket client.',
                    contentType: 'html',
                    responses: { 101: { type: 'string' } },
                });
            },
        },

        to: (room) => hub.to(room),
        broadcast: (data) => hub.broadcast(data),
        get clientCount() {
            return hub.clients.size;
        },
    };
}

function readNumber(options: SocketExtensionOptions, name: Exclude<keyof SocketExtensionOptions, 'origins'>, fallback: number): number {
    const value = options[name] ?? fallback;
    // Timers and `ws` overflow above this limit, and would then act as if it was 0 or 1.
    if (!Number.isInteger(value) || value < 0 || value > 2 ** 31 - 1) {
        throw new Error(`[kusto-socket] ${name} must be a whole number from 0 to 2147483647.`);
    }
    return value;
}

/** `WS(handlers, options?)` or `WS(path, handlers, options?)`. */
function readRoute(args: any[]): { path: string; handlers: SocketHandlers } & SocketRouteOptions {
    const [path, handlers, options] = typeof args[0] === 'string' ? args : ['/', ...args];
    if (!path.startsWith('/')) throw new Error(`[kusto-socket] WS(): the path '${path}' must start with '/'.`);
    const given = ['open', 'message', 'close'].map((name) => handlers?.[name]).filter((handler) => handler !== undefined);
    if (given.length === 0 || given.some((handler) => typeof handler !== 'function')) {
        throw new Error('[kusto-socket] WS() needs an object with at least one of the functions open, message and close.');
    }
    return { path, handlers, summary: options?.summary };
}
