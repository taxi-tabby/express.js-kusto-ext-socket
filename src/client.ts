import type { Socket } from 'net';
import { types } from 'util';
import type { Request } from 'express';
import type { WebSocket } from 'ws';
import type { KustoLog, SocketClient, SocketHandlers, SocketTarget } from './types';

/** A message as it goes on the wire. Encoded once, however many clients receive it. */
interface Message {
    payload: ArrayBufferView | ArrayBufferLike;
    binary: boolean;
}

function encode(data: unknown): Message {
    if (ArrayBuffer.isView(data) || types.isAnyArrayBuffer(data)) return { payload: data, binary: true };
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    if (text === undefined) throw new TypeError(`[kusto-socket] Cannot send a value of type ${typeof data}.`);
    return { payload: Buffer.from(text), binary: false };
}

/** The connected clients of one extension and the rooms they are in. */
export class RoomHub {
    readonly clients = new Set<Connection>();
    private readonly rooms = new Map<string, Set<Connection>>();
    private heartbeat?: NodeJS.Timeout;
    private running = 0;
    private waiting: (() => void)[] = [];

    constructor(private readonly heartbeatInterval: number, readonly maxBuffered: number) {}

    add(client: Connection): void {
        this.clients.add(client);
        if (this.heartbeatInterval > 0 && !this.heartbeat) {
            this.heartbeat = setInterval(() => this.clients.forEach((each) => each.checkAlive()), this.heartbeatInterval).unref();
        }
    }

    remove(client: Connection): void {
        this.clients.delete(client);
        client.rooms.forEach((room) => this.leave(client, room));
        if (this.clients.size === 0) {
            clearInterval(this.heartbeat);
            this.heartbeat = undefined;
        }
        this.settle();
    }

    /** Count a handler as running until it has settled. It must not reject. */
    track(handler: Promise<void>): void {
        this.running++;
        void handler.then(() => {
            this.running--;
            this.settle();
        });
    }

    /** Whether within `ms` no client is connected and no handler is running any more. */
    idleWithin(ms: number): Promise<boolean> {
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, ms, false);
            this.waiting.push(() => {
                clearTimeout(timer);
                resolve(true);
            });
            this.settle();
        });
    }

    private settle(): void {
        if (this.clients.size === 0 && this.running === 0) this.waiting.splice(0).forEach((resolve) => resolve());
    }

    join(client: Connection, room: string): void {
        const members = this.rooms.get(room);
        if (members) members.add(client);
        else this.rooms.set(room, new Set([client]));
    }

    leave(client: Connection, room: string): void {
        const members = this.rooms.get(room);
        if (members?.delete(client) && members.size === 0) this.rooms.delete(room);
    }

    to(room: string, except?: Connection): SocketTarget {
        return { send: (data) => this.deliver(this.rooms.get(room), data, except) };
    }

    broadcast(data: unknown): void {
        this.deliver(this.clients, data);
    }

    private deliver(clients: ReadonlySet<Connection> | undefined, data: unknown, except?: Connection): void {
        const message = encode(data);
        clients?.forEach((client) => {
            if (client !== except) client.deliver(message);
        });
    }
}

/** One open connection. It stays in the hub until its socket is closed. */
export class Connection implements SocketClient {
    readonly data: Record<string, any> = {};
    readonly rooms = new Set<string>();
    private readonly socket: Socket;
    /** Route address for the log. The query string is left out because tokens travel in it. */
    private readonly path: string;
    private bytesSeen = -1;
    /** What others sent while `open` was running. It waits, because `open` may still refuse this client. */
    private held?: Message[] = [];
    private heldBytes = 0;

    constructor(
        readonly ws: WebSocket,
        req: Request,
        private readonly handlers: SocketHandlers,
        private readonly hub: RoomHub,
        private readonly log: KustoLog,
    ) {
        this.socket = req.socket;
        this.path = req.originalUrl.split('?')[0];
        hub.add(this);

        // Without this listener a broken frame from a client would end the process. 'close' follows it anyway.
        ws.on('error', () => {});
        ws.on('message', (data, isBinary) => {
            // Already closing, for example after a failed `open`: this client is no longer served.
            if (ws.readyState !== ws.OPEN) return;
            hub.track(this.run('message', () => handlers.message?.(this, isBinary ? data as Buffer : data.toString())));
        });
        const opened = this.open(req);
        ws.on('close', (code, reason) => {
            // Tracked before the client is removed, so that the hub is not idle in between.
            hub.track(opened.then(() => this.run('close', () => handlers.close?.(this, code, reason.toString()))));
            hub.remove(this);
        });
    }

    send(data: unknown): boolean {
        return this.transmit(encode(data));
    }

    join(room: string): void {
        // An async handler can still be running after its client has left. Nothing would undo a join then.
        if (!this.hub.clients.has(this)) return;
        this.rooms.add(room);
        this.hub.join(this, room);
    }

    leave(room: string): void {
        this.rooms.delete(room);
        this.hub.leave(this, room);
    }

    to(room: string): SocketTarget {
        return this.hub.to(room, this);
    }

    close(code = 1000, reason?: string): void {
        this.ws.close(code, reason);
    }

    /** Pass on a message to a room or to everyone, once `open` has settled. */
    deliver(message: Message): void {
        if (!this.held) this.transmit(message);
        else if (this.canTakeMore()) {
            this.held.push(message);
            this.heldBytes += message.payload.byteLength;
        }
    }

    private transmit({ payload, binary }: Message): boolean {
        if (!this.canTakeMore()) return false;
        this.ws.send(payload, { binary });
        return true;
    }

    /** Whether the connection is open and keeps up. If it does not keep up, it is cut. */
    private canTakeMore(): boolean {
        const { ws, hub: { maxBuffered } } = this;
        if (ws.readyState !== ws.OPEN) return false;
        const waiting = ws.bufferedAmount + this.heldBytes;
        if (maxBuffered === 0 || waiting <= maxBuffered) return true;
        const reason = this.held ? `because the open handler of ${this.path} takes too long` : `of ${this.path} that does not keep up`;
        this.log.Warn(`[kusto-socket] Cut a client ${reason}, ${waiting} bytes were waiting.`);
        ws.terminate();
        return false;
    }

    /** Cut the connection if nothing has arrived since the last ping, not even the answer to it. */
    checkAlive(): void {
        const { ws, socket: { bytesRead } } = this;
        if (bytesRead === this.bytesSeen) return ws.terminate();
        // A paused socket is not read, so silence proves nothing. Judge it after a full round of reading.
        this.bytesSeen = ws.isPaused ? -1 : bytesRead;
        ws.ping();
    }

    /** Messages in both directions wait until `open` has settled. */
    private async open(req: Request): Promise<void> {
        this.ws.pause();
        await this.run('open', () => this.handlers.open?.(this, req));
        const held = this.held!;
        this.held = undefined;
        this.heldBytes = 0;
        held.forEach((message) => this.transmit(message));
        this.ws.resume();
    }

    /** Run a handler. A failure costs this connection, never the process. */
    private async run(name: string, handler: () => unknown): Promise<void> {
        try {
            await handler();
        } catch (error) {
            this.log.Error(`[kusto-socket] The ${name} handler of ${this.path} failed`, { error });
            this.ws.close(1011);
        }
    }
}
