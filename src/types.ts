import type { Express, Request, Router, RequestHandler } from 'express';
import type { WebSocket } from 'ws';

/**
 * Minimal structural mirror of the Express.js-Kusto core extension contract
 * (`@lib/extensions/extensionTypes`). The core validates extensions *structurally*
 * at load time, so this package depends only on these shapes — not on the core
 * package — which keeps it independently buildable and publishable. These must stay
 * structurally compatible with the core's contract.
 */

/** Stable router context an extension router method receives (mirror of core `RouterContext`). */
export interface KustoRouterContext {
    router: Router;
    basePath: string;
    wrapHandler(handler: (...args: any[]) => any, serialize?: any): RequestHandler;
    wrapMiddleware(handler: (...args: any[]) => any): RequestHandler;
    registerDocumentation(method: string, path: string, config: any): void;
    [key: string]: any;
}

/** Minimal logger surface (mirror of the core `log`). */
export interface KustoLog {
    Info(message: string, meta?: any): void;
    Warn(message: string, meta?: any): void;
    Error(message: string, meta?: any): void;
    Debug?(message: string, meta?: any): void;
    [level: string]: any;
}

/** Context for `onInit` (mirror of core `ExtensionInitContext`). */
export interface KustoExtensionInitContext {
    app: Express;
    config: Record<string, any>;
    registerMiddleware(mw: RequestHandler): void;
    log: KustoLog;
}

/** Context for `onShutdown` (mirror of core `ExtensionShutdownContext`, core 0.7.0 and later). */
export interface KustoExtensionShutdownContext {
    graceMs: number;
    drained: Promise<boolean>;
    log: KustoLog;
}

/** Context for `onBuild` (mirror of core `ExtensionBuildContext`). */
export interface KustoExtensionBuildContext {
    rootDir: string;
    appDir: string;
    isProduction: boolean;
    log: KustoLog;
}

/** A Kusto extension object (mirror of core `KustoExtension`). */
export interface KustoExtension {
    name: string;
    version?: string;
    routerMethods?: Record<string, (ctx: KustoRouterContext, ...args: any[]) => void>;
    onInit?(ctx: KustoExtensionInitContext): void | Promise<void>;
    onShutdown?(ctx: KustoExtensionShutdownContext): void | Promise<void>;
    onBuild?(ctx: KustoExtensionBuildContext): void | Promise<void>;
}

/** Options of `socket()`. Numbers are milliseconds or bytes, from 0 to 2147483647. */
export interface SocketExtensionOptions {
    /**
     * Browser origins allowed besides the server's own host, e.g. `['https://example.com']`.
     * `'*'` allows every site. A client that sends no `Origin` header (not a browser) is always allowed.
     */
    origins?: readonly string[] | '*';
    /** How often to ping. A client that stays silent until the next ping is cut. `0` turns it off. Default 30000. */
    heartbeatInterval?: number;
    /** Largest message a client may send. A larger one closes its connection with 1009. `0` means no limit. Default 1 MiB. */
    maxPayload?: number;
    /** A client with more than this still waiting to be sent is cut on the next `send`. `0` means no limit. Default 1 MiB. */
    maxBuffered?: number;
    /** How long a client may take to confirm that the connection closes, before it is cut. Default 5000. */
    closeTimeout?: number;
    /** How long middleware may take before the connection is refused with 503. `0` means no limit. Default 10000. */
    handshakeTimeout?: number;
}

/** Options of one `WS()` route. */
export interface SocketRouteOptions {
    /** Summary shown in the API docs. */
    summary?: string;
}

/** Where a message goes. Strings and binary data are sent as they are, anything else as JSON. */
export interface SocketTarget {
    send(data: unknown): void;
}

/** One connected client. */
export interface SocketClient {
    /** Free storage for this connection. */
    readonly data: Record<string, any>;
    /** Rooms this client is in, or was in when its connection ended. So `close` can tell them who left. */
    readonly rooms: ReadonlySet<string>;
    /** The underlying `ws` socket. */
    readonly ws: WebSocket;
    /**
     * Send to this client. Strings and binary data are sent as they are, anything else as JSON.
     * Returns `false` if the connection is closing, or was cut because the client does not keep up.
     */
    send(data: unknown): boolean;
    join(room: string): void;
    leave(room: string): void;
    /** Everyone in `room` except this client. */
    to(room: string): SocketTarget;
    /** Close the connection. `code` is 1000 (default) or 3000-4999, `reason` at most 123 bytes. */
    close(code?: number, reason?: string): void;
}

/**
 * Handlers of a `WS()` route. All may be async. If one throws or rejects, the error is logged and only
 * that connection is closed, with 1011.
 */
export interface SocketHandlers {
    /**
     * The connection is open. Until a returned promise settles, the client's messages wait, and so do rooms
     * and broadcasts for it. A client that is closed here never gets them.
     */
    open?(client: SocketClient, req: Request): unknown;
    /** Text arrives as a string, binary data as a Buffer. */
    message?(client: SocketClient, data: string | Buffer): unknown;
    /** The connection is gone. Runs once, after `open` has settled. */
    close?(client: SocketClient, code: number, reason: string): unknown;
}

/** The extension object. Import it from the activation file to reach clients from any route. */
export interface SocketExtension extends KustoExtension {
    /** Everyone in `room`. */
    to(room: string): SocketTarget;
    /** Send to every connected client. */
    broadcast(data: unknown): void;
    /** Number of connected clients. */
    readonly clientCount: number;
}
