/**
 * Adds `WS` to the framework's `ExpressRouter` type. Refer to it in the activation file
 * (`src/app/extensions/socket.ts`):
 *
 *   /// <reference types="@expressjs-kusto/socket/augment" />
 */
import type { SocketHandlers, SocketRouteOptions } from './types';

// The import above makes this an addition to the router's module. Without any import TypeScript would take
// it for the whole module, and `ExpressRouter` would lose everything else it has.
// @ts-ignore That module exists in a project, not in this package.
declare module '@lib/http/routing/expressRouter' {
    interface ExpressRouter {
        /** Accept WebSocket connections at this route's address. Middleware and `WITH()` run first. */
        WS(handlers: SocketHandlers, options?: SocketRouteOptions): this;
        /** Accept WebSocket connections at `path` below this route's address. */
        WS(path: string, handlers: SocketHandlers, options?: SocketRouteOptions): this;
    }
}
