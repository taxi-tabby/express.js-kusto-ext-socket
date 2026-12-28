import { EXPRESS, boot, cleanup, connect, handshake, tcp, until } from './helpers';

afterEach(cleanup);
const stop = (s: any) => new Promise<void>((r) => s.close(() => r()));

describe.each(EXPRESS)('shutdown (%s)', (_name, pkg) => {
    test('server.close() closes clients with 1001 and completes', async () => {
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({ open() {} }));
        const c = await connect(h, '/c');
        await stop(h.server);
        expect(await c.closed).toBe(1001);
        // The server can report the end of its last connection before that connection does.
        await until(() => h.ext.clientCount === 0);
    });

    test('a client that ignores the close frame is cut after closeTimeout', async () => {
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({ open() {} }), { closeTimeout: 80 });
        const c = await connect(h, '/c');
        c.ws.pause();
        const t = Date.now();
        await stop(h.server);
        expect(Date.now() - t).toBeGreaterThan(70);
        expect(Date.now() - t).toBeLessThan(10_000);
    });

    test('a handshake still in middleware when shutdown starts is refused', async () => {
        const opened = jest.fn();
        let proceed: any;
        const h = await boot(pkg, ({ app, mount }) => {
            app.use((_q: any, _s: any, next: any) => { proceed = next; });
            mount('/c').WS({ open: opened });
        });
        const pending = expect(connect(h, '/c')).rejects.toThrow('HTTP 503');
        await until(() => !!proceed);
        await stop(h.server);
        await pending;
        proceed();
        expect(opened).not.toHaveBeenCalled();
    });

    test('a handshake that arrives after shutdown has started is refused', async () => {
        const opened = jest.fn();
        const h = await boot(pkg, ({ app, mount }) => {
            // Its connection stays usable for the handshake behind it, although the server no longer listens.
            app.get('/last', (_q: any, res: any) => { h.server.close(); setTimeout(() => res.send('last'), 20); });
            mount('/c').WS({ open: opened });
        });
        const s = tcp(h, `GET /last HTTP/1.1\r\nHost: a\r\n\r\n${handshake('/c')}`);
        let out = '';
        s.on('data', (d) => (out += d));
        await until(() => s.closed);
        expect(out).toMatch(/200 OK[^]*last[^]*503 Service Unavailable/);
        expect(opened).not.toHaveBeenCalled();
    });

    test('an HTTP answer that has started is still completed', async () => {
        const h = await boot(pkg, ({ app }) => {
            app.use((_q: any, res: any) => { res.status(401).json({ error: 'no' }); h.server.close(); });
        });
        await expect(connect(h, '/c')).rejects.toThrow('HTTP 401 {"error":"no"}');
    });

    test('a client that hangs up without reading is cut after closeTimeout', async () => {
        let client: any;
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({
            open(c: any) {
                client = c;
                // Stands in for data that never leaves because nobody reads it: the socket cannot finish.
                c.ws._socket.end = () => {};
            },
        }), { closeTimeout: 80 });
        const s = tcp(h, handshake('/c'));
        await until(() => !!client);
        s.end();
        await until(() => client.ws.readyState === client.ws.CLOSING);
        const t = Date.now();
        await Promise.all([stop(h.server), stop(h.server)]);
        expect(Date.now() - t).toBeLessThan(10_000);
        s.destroy();
    });

    test('onShutdown waits for the close handlers of all clients', async () => {
        const events: string[] = [];
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({
            async close() {
                await new Promise((r) => setTimeout(r, 100));
                events.push('closed');
            },
        }));
        await connect(h, '/c');
        await connect(h, '/c');
        h.server.close();
        await h.ext.onShutdown!({ graceMs: 5000, drained: Promise.resolve(true), log: h.log });
        expect(events).toEqual(['closed', 'closed']);
        expect(h.log.Warn).not.toHaveBeenCalled();
    });

    test('onShutdown waits for a message handler whose client has left', async () => {
        let finish!: () => void;
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({
            message: () => new Promise<void>((r) => { finish = r; }),
        }));
        const c = await connect(h, '/c');
        c.ws.send('x');
        await until(() => !!finish);
        h.server.close();
        await until(() => h.ext.clientCount === 0);
        let ended = false;
        const done = Promise.resolve(h.ext.onShutdown!({ graceMs: 5000, drained: Promise.resolve(true), log: h.log })).then(() => { ended = true; });
        await new Promise((r) => setTimeout(r, 100));
        expect(ended).toBe(false);
        finish();
        await done;
    });

    test('onShutdown cuts a client that does not answer after the grace, and still waits for its close handler', async () => {
        const events: string[] = [];
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({
            async close() {
                await new Promise((r) => setTimeout(r, 100));
                events.push('closed');
            },
        }), { closeTimeout: 60_000 });
        const c = await connect(h, '/c');
        c.ws.pause();
        h.server.close();
        await h.ext.onShutdown!({ graceMs: 200, drained: Promise.resolve(true), log: h.log });
        expect(events).toEqual(['closed']);
        expect(h.log.Warn).not.toHaveBeenCalled();
    });

    test('onShutdown gives up after the grace', async () => {
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({ close: () => new Promise(() => {}) }));
        await connect(h, '/c');
        h.server.close();
        const t = Date.now();
        await h.ext.onShutdown!({ graceMs: 200, drained: Promise.resolve(true), log: h.log });
        expect(Date.now() - t).toBeLessThan(5000);
        expect(h.log.Warn).toHaveBeenCalledTimes(1);
    });

    test('works again after the server is restarted', async () => {
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({ open: (c: any) => c.send('hi') }));
        await connect(h, '/c');
        await stop(h.server);
        await h.listen();
        expect(await (await connect(h, '/c')).next()).toBe('hi');
    });
});
