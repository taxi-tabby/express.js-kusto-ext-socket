import { EXPRESS, boot, cleanup, connect, sleep, until } from './helpers';

afterEach(cleanup);

describe.each(EXPRESS)('messaging (%s)', (_name, pkg) => {
    test('text arrives as string, binary as Buffer, objects are sent as JSON', async () => {
        const got: any[] = [];
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({ message: (c: any, d: any) => { got.push(d); c.send({ n: got.length }); } }));
        const c = await connect(h, '/c');
        c.ws.send('hey');
        expect(await c.next()).toBe('{"n":1}');
        c.ws.send(Buffer.from([1, 2]));
        await c.next();
        expect(got).toEqual(['hey', Buffer.from([1, 2])]);
    });

    test('rooms: to() skips the sender, ext.to() and broadcast() reach everyone, leave() stops delivery', async () => {
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({
            open: (c: any, req: any) => { c.join(req.query.r); c.send('ready'); },
            message: (c: any, d: string) => { if (d === 'leave') { c.leave('a'); c.send('left'); } else c.to('a').send(d); },
        }));
        const [a1, a2, b] = await Promise.all(['a', 'a', 'b'].map((r) => connect(h, `/c?r=${r}`)));
        await Promise.all([a1, a2, b].map((c) => c.next()));
        a1.ws.send('from a1');
        expect(await a2.next()).toBe('from a1');
        a2.ws.send('leave');
        expect(await a2.next()).toBe('left');
        h.ext.to('a').send('room');
        h.ext.broadcast('all');
        expect(await a1.next()).toBe('room');
        expect(await a1.next()).toBe('all');
        expect(await a2.next()).toBe('all');
        expect(await b.next()).toBe('all');
    });

    test('messages wait for an async open()', async () => {
        const seen: any[] = [];
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({
            open: async (c: any) => { await sleep(60); c.data.user = 'kim'; },
            message: (c: any, d: string) => { seen.push([c.data.user, d]); },
        }));
        const c = await connect(h, '/c');
        c.ws.send('1'); c.ws.send('2');
        await until(() => seen.length === 2);
        expect(seen).toEqual([['kim', '1'], ['kim', '2']]);
    });

    test('what others send waits until an async open() has accepted the client', async () => {
        let decide = () => {};
        const decided = new Promise<void>((resolve) => { decide = resolve; });
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({
            async open(c: any, req: any) {
                c.join('a');
                c.send('one moment');
                await decided;
                if (req.query.token !== 'good') return c.close(4401, 'please log in');
                c.send('welcome');
            },
        }));
        const [refused, accepted] = [await connect(h, '/c'), await connect(h, '/c?token=good')];
        h.ext.broadcast('to all');
        h.ext.to('a').send('to the room');
        decide();
        expect(await refused.closed).toBe(4401);
        expect(refused.all).toEqual(['one moment']);
        h.ext.broadcast('later');
        await until(() => accepted.all.length === 5);
        expect(accepted.all).toEqual(['one moment', 'welcome', 'to all', 'to the room', 'later']);
    });

    test('maxBuffered also limits what waits for an open() that never ends', async () => {
        let finish = () => {};
        const finished = new Promise<void>((resolve) => { finish = resolve; });
        const h = await boot(pkg, ({ mount }) => {
            mount('/slow').WS({ open: () => finished });
            mount('/stuck').WS({ open: () => new Promise(() => {}) });
        }, { maxBuffered: 1000 });
        const [slow, stuck] = [await connect(h, '/slow'), await connect(h, '/stuck')];
        const text = 'x'.repeat(600);
        h.ext.broadcast(text);
        h.ext.broadcast(text);
        finish();
        await until(() => slow.all.length === 2);
        expect(h.ext.clientCount).toBe(2);
        h.ext.broadcast('more');
        expect(await stuck.closed).toBe(1006);
        await until(() => slow.all.length === 3);
        expect([slow.all, stuck.all]).toEqual([[text, text, 'more'], []]);
        expect(h.log.Warn.mock.calls).toEqual([[expect.stringContaining('open handler of /stuck')]]);
    });

    test('open() can tell everyone about the new client, itself included', async () => {
        let ext: any;
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({ open: () => ext.broadcast({ online: ext.clientCount }) }));
        ext = h.ext;
        const first = await connect(h, '/c');
        expect(await first.next()).toBe('{"online":1}');
        const second = await connect(h, '/c');
        expect([await first.next(), await second.next()]).toEqual(['{"online":2}', '{"online":2}']);
    });

    test('async handlers can still reach the rooms of a client that has left', async () => {
        let ext: any;
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({
            open(c: any) { c.join('a'); c.send('in'); },
            async message(c: any, data: any) {
                await until(() => ext.clientCount === 1);
                for (const room of c.rooms) c.to(room).send(`said ${data}`);
            },
            async close(c: any) {
                await sleep(10);
                for (const room of c.rooms) c.to(room).send('left');
            },
        }));
        ext = h.ext;
        const [kim, lee] = [await connect(h, '/c'), await connect(h, '/c')];
        await Promise.all([kim.next(), lee.next()]);
        lee.ws.send('bye');
        lee.ws.close();
        expect([await kim.next(), await kim.next()].sort()).toEqual(['left', 'said bye']);
    });

    test('close() runs once, nothing reaches the client any more and a late join is ignored', async () => {
        const closed = jest.fn();
        let client: any;
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({ open: (c: any) => { client = c; c.join('a'); }, close: closed }));
        const c = await connect(h, '/c');
        await until(() => !!client);
        c.ws.close(4001, 'bye');
        await until(() => closed.mock.calls.length > 0);
        expect(closed.mock.calls).toEqual([[client, 4001, 'bye']]);
        client.join('b');
        expect([...client.rooms]).toEqual(['a']);
        expect(h.ext.clientCount).toBe(0);
        expect(client.send('x')).toBe(false);
    });

    test('close() waits for open() and can still tell the rooms who left', async () => {
        const order: string[] = [];
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({
            async open(c: any, req: any) {
                c.join('a');
                c.data.name = req.query.n;
                c.send('in');
                await sleep(50);
                order.push(`open ${c.data.name}`);
            },
            close(c: any) {
                order.push(`close ${c.data.name}`);
                for (const room of c.rooms) c.to(room).send(`${c.data.name} left`);
            },
        }));
        const kim = await connect(h, '/c?n=kim');
        const lee = await connect(h, '/c?n=lee');
        await Promise.all([kim.next(), lee.next()]);
        lee.ws.terminate();
        expect(await kim.next()).toBe('lee left');
        expect(order).toEqual(['open kim', 'open lee', 'close lee']);
    });

    test('nothing more is delivered after open() has failed', async () => {
        const message = jest.fn();
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({ async open() { await sleep(20); throw new Error('boom'); }, message }));
        const c = await connect(h, '/c');
        for (let i = 0; i < 3; i++) c.ws.send('x');
        expect(await c.closed).toBe(1011);
        expect(message).not.toHaveBeenCalled();
    });

    test('binary views are sent as binary, and a value without a JSON form is an error', async () => {
        let client: any;
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({ open: (c: any) => { client = c; } }));
        const c = await connect(h, '/c');
        const got: any[] = [];
        c.ws.on('message', (data, isBinary) => got.push([...(data as Buffer), isBinary]));
        client.send(new Uint8Array([1, 2]));
        client.send(new Uint8Array([3]).buffer);
        client.send('é');
        await until(() => got.length === 3);
        expect(got).toEqual([[1, 2, true], [3, true], [0xc3, 0xa9, false]]);
        expect(() => client.send(undefined)).toThrow('[kusto-socket]');
        expect(() => h.ext.broadcast(() => {})).toThrow('[kusto-socket]');
    });

    test.each([
        ['sync open', { open() { throw new Error('boom'); } }],
        ['async open', { async open() { throw new Error('boom'); } }],
        ['sync message', { message() { throw new Error('boom'); } }],
        ['async message', { async message() { throw new Error('boom'); } }],
    ])('a failing %s closes only that connection with 1011', async (_n, handlers) => {
        const h = await boot(pkg, ({ mount }) => { mount('/bad').WS(handlers); mount('/ok').WS({ message: (c: any, d: any) => c.send(d) }); });
        const ok = await connect(h, '/ok');
        const bad = await connect(h, '/bad');
        bad.ws.send('x');
        expect(await bad.closed).toBe(1011);
        expect(h.log.Error).toHaveBeenCalled();
        ok.ws.send('still here');
        expect(await ok.next()).toBe('still here');
    });

    test('a message over maxPayload closes with 1009', async () => {
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({ message() {} }), { maxPayload: 10 });
        const c = await connect(h, '/c');
        c.ws.send('x'.repeat(11));
        expect(await c.closed).toBe(1009);
    });

    test('a client that stops reading is cut once maxBuffered is exceeded', async () => {
        let client: any;
        const h = await boot(pkg, ({ mount }) => mount('/c').WS({ open: (c: any) => { client = c; } }), { maxBuffered: 1000 });
        const c = await connect(h, '/c');
        await until(() => !!client);
        c.ws.pause();
        const chunk = 'x'.repeat(1024 * 1024);
        let sent = 0;
        while (sent < 200 && client.send(chunk)) sent++;
        expect(sent).toBeLessThan(200);
        await until(() => h.ext.clientCount === 0);
    });
});

// Does not depend on the Express version.
describe('heartbeat', () => {
    // The sockets are real, but the tests decide when the next ping is due. So a slow computer changes nothing.
    beforeEach(() => {
        jest.useFakeTimers({
            doNotFake: ['Date', 'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'],
        });
    });
    afterEach(() => { jest.useRealTimers(); });

    test('drops a client that has not answered by the next ping, and keeps one that has', async () => {
        const sockets: any[] = [];
        const h = await boot('express', ({ mount }) => mount('/c').WS({ open: (c: any) => { sockets.push(c.ws); } }));
        const live = await connect(h, '/c');
        const dead = await connect(h, '/c', { autoPong: false });
        for (let i = 0; i < 3; i++) {
            const answered = new Promise((r) => sockets[0].once('pong', r));
            jest.advanceTimersByTime(30_000);
            await answered;
        }
        expect(await dead.closed).toBe(1006);
        await until(() => h.ext.clientCount === 1);
        expect(live.ws.readyState).toBe(live.ws.OPEN);
    });

    test('spares a client that sends something, even if it does not answer', async () => {
        let received = 0;
        const h = await boot('express', ({ mount }) => mount('/c').WS({ message() { received++; } }), { heartbeatInterval: 1000 });
        const busy = await connect(h, '/c', { autoPong: false });
        for (let i = 1; i <= 3; i++) {
            jest.advanceTimersByTime(1000);
            busy.ws.send('x');
            await until(() => received === i);
        }
        jest.advanceTimersByTime(2000); // silent for a whole round
        expect(await busy.closed).toBe(1006);
    });

    test('spares a client whose open() takes long', async () => {
        let finish = () => {};
        const finished = new Promise<void>((resolve) => { finish = resolve; });
        let received = 0;
        const h = await boot('express', ({ mount }) => {
            mount('/c').WS({ open: () => finished, message() { received++; } });
        }, { heartbeatInterval: 1000 });
        const c = await connect(h, '/c');
        // More than the server takes in while open() runs, so the answers to its pings get stuck behind this.
        c.ws.send('x'.repeat(500_000));
        for (let i = 0; i < 4; i++) {
            const pinged = new Promise((r) => c.ws.once('ping', r));
            jest.advanceTimersByTime(1000);
            await Promise.race([pinged, c.closed]);
        }
        finish();
        await new Promise((r) => process.nextTick(r)); // open() has settled, but nothing has been read since
        jest.advanceTimersByTime(1000);
        await until(() => received === 1);
        expect(h.ext.clientCount).toBe(1);
    });

    test('runs only while there are clients, and never with 0', async () => {
        for (const [heartbeatInterval, timers] of [[1000, 1], [0, 0]]) {
            const h = await boot('express', ({ mount }) => mount('/c').WS({ open() {} }), { heartbeatInterval });
            for (let i = 0; i < 2; i++) {
                const c = await connect(h, '/c');
                expect(jest.getTimerCount()).toBe(timers);
                c.ws.close();
                await until(() => h.ext.clientCount === 0);
                expect(jest.getTimerCount()).toBe(0);
            }
        }
    });
});
