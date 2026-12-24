import { Readable } from 'stream';
import { socket } from '../src';
import { isOriginAllowed, parseOrigins } from '../src/origin';
import { EXPRESS, boot, cleanup, connect, handshake, sleep, tcp, until } from './helpers';
import type { Harness } from './helpers';

afterEach(cleanup);

/** Send raw text. Resolves with all that arrived until the server closed the socket. */
const raw = (h: Harness, text: string): Promise<string> => new Promise((resolve) => {
    const s = tcp(h, text);
    let out = '';
    s.on('data', (d) => (out += d));
    s.on('close', () => resolve(out));
});

describe.each(EXPRESS)('handshake (%s)', (_name, pkg) => {
    const hello = { open: (c: any) => c.send('hi') };

    test('connects, with params, query and middleware state on req', async () => {
        const h = await boot(pkg, ({ app, mount }) => {
            app.use((req: any, _res: any, next: any) => { req.user = 'kim'; next(); });
            mount('/rooms/:id').WS({ open: (c: any, req: any) => c.send({ id: req.params.id, q: req.query.a, user: req.user }) });
        });
        const c = await connect(h, '/rooms/42?a=1');
        expect(JSON.parse(await c.next())).toEqual({ id: '42', q: '1', user: 'kim' });
    });

    test('accepts a sub path', async () => {
        const h = await boot(pkg, ({ mount }) => mount('/chat').WS('/live', hello));
        expect(await (await connect(h, '/chat/live')).next()).toBe('hi');
        await expect(connect(h, '/chat')).rejects.toThrow('HTTP 404');
    });

    test('middleware can reject before the connection opens', async () => {
        const opened = jest.fn();
        const h = await boot(pkg, ({ mount }) => {
            const m = mount('/chat');
            m.router.use((_q: any, res: any) => res.status(401).json({ error: 'no' }));
            m.WS({ open: opened });
        });
        await expect(connect(h, '/chat')).rejects.toThrow('HTTP 401 {"error":"no"}');
        expect(opened).not.toHaveBeenCalled();
    });

    test('unknown path is 404 and a plain GET on a WS path is 404', async () => {
        const h = await boot(pkg, ({ mount }) => mount('/chat').WS(hello));
        await expect(connect(h, '/nope')).rejects.toThrow('HTTP 404');
        expect(await raw(h, handshake('/nope'))).toContain('Connection: close');
        expect((await fetch(`http://127.0.0.1:${h.port}/chat`)).status).toBe(404);
    });

    test('warns when an HTTP handler answers the upgrade', async () => {
        const h = await boot(pkg, ({ mount }) => {
            const m = mount('/chat');
            m.router.get('/', (_q: any, res: any) => res.send('page'));
            m.WS(hello);
        });
        await expect(connect(h, '/chat')).rejects.toThrow('HTTP 200 page');
        expect(h.log.Warn).toHaveBeenCalledWith(expect.stringContaining('/chat'));
    });

    test('origin: same host and missing allowed, others refused, allowlist honoured', async () => {
        const h = await boot(pkg, ({ mount }) => mount('/chat').WS(hello), { origins: ['https://ok.example'] });
        await connect(h, '/chat');
        await connect(h, '/chat', { origin: `http://127.0.0.1:${h.port}` });
        await connect(h, '/chat', { origin: 'https://ok.example' });
        await expect(connect(h, '/chat', { origin: 'https://evil.example' })).rejects.toThrow('HTTP 403');
        await expect(connect(h, '/chat', { origin: 'null' })).rejects.toThrow('HTTP 403');
    });

    test('origin: X-Forwarded-Host and X-Forwarded-Proto count only behind a trusted proxy', async () => {
        const headers = { 'X-Forwarded-Host': 'site.example', 'X-Forwarded-Proto': 'https' };
        const direct = await boot(pkg, ({ mount }) => mount('/chat').WS(hello));
        await connect(direct, '/chat', { origin: `http://127.0.0.1:${direct.port}`, headers });
        await expect(connect(direct, '/chat', { origin: 'https://site.example', headers })).rejects.toThrow('HTTP 403');
        const proxied = await boot(pkg, ({ app, mount }) => { app.set('trust proxy', 1); mount('/chat').WS(hello); });
        await connect(proxied, '/chat', { origin: 'https://site.example', headers });
        await expect(connect(proxied, '/chat', { origin: 'http://site.example', headers })).rejects.toThrow('HTTP 403');
        expect(proxied.log.Warn).toHaveBeenCalledWith(expect.stringMatching(/from http:\/\/site\.example, .* as 'https:\/\/site\.example'/));
    });

    test.each<[string, boolean]>([
        ['this version of Node', false],
        // Cannot be imitated from Node 26 on, which reads the body of an upgrade request itself.
        ...(parseInt(process.versions.node) < 26 ? [['a version without shouldUpgradeCallback', true] as [string, boolean]] : []),
    ])('an upgrade other than WebSocket (h2c) is served as ordinary HTTP on %s', async (_n, older) => {
        const h = await boot(pkg, ({ app, express, mount }) => {
            mount('/chat').WS(hello);
            app.post('/echo', express.json(), (req: any, res: any) => res.json({ got: req.body, empty: req.headers['x-empty'] }));
        });
        if (older) (h.server as any).shouldUpgradeCallback = () => true;
        const post = (connection: string, rest: string) => `POST /echo HTTP/1.1\r\nHost: a\r\nX-Empty:\r\nConnection: ${connection}\r\n`
            + `Upgrade: h2c\r\nHTTP2-Settings: AAA\r\nContent-Type: application/json\r\n${rest}`;
        // Both on one connection: a body that arrives in two parts, then a chunked one.
        const s = tcp(h, post('Upgrade, HTTP2-Settings', 'Content-Length: 9\r\n\r\n{"a"')).setNoDelay(true);
        let out = '';
        s.on('data', (d) => (out += d));
        await sleep(30);
        s.write(':"1"}');
        await until(() => out.includes('{"got":{"a":"1"},"empty":""}'));
        s.write(post('Upgrade, HTTP2-Settings, close', 'Transfer-Encoding: chunked\r\n\r\n9\r\n{"b":"2"}\r\n0\r\n\r\n'));
        await until(() => out.includes('{"got":{"b":"2"},"empty":""}') && s.closed);
        expect(await (await connect(h, '/chat')).next()).toBe('hi');
    });

    test.each([
        ['more headers than Node keeps', null, 1100, [], '431'],
        ['more headers than maxHeadersCount', 50, 100, [], '431'],
        ['very many headers but no limit', 0, 1100, ['/outer'], '200'],
    ])('the body of an h2c request with %s never passes for another request', async (_n, maxHeadersCount, count, requests, status) => {
        const seen: string[] = [];
        const h = await boot(pkg, ({ app }) => app.use((req: any, res: any) => { seen.push(req.url); res.end(); }));
        Object.assign(h.server, { shouldUpgradeCallback: () => true, keepAliveTimeout: 20, keepAliveTimeoutBuffer: 0, maxHeadersCount });
        const inner = 'GET /inner HTTP/1.1\r\nHost: a\r\n\r\n';
        const answer = await raw(h, 'POST /outer HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n'
            + `${'a:b\r\n'.repeat(count)}Content-Length: ${inner.length}\r\n\r\n${inner}`);
        expect([seen, answer.slice(9, 12)]).toEqual([requests, status]);
    });

    test('the keep-alive timeout of an answer does not cut an h2c request that was waiting behind it', async () => {
        const h = await boot(pkg, ({ app }) => {
            app.get('/', (req: any, res: any) => setTimeout(() => res.send(`answer ${req.query.n}`), 80));
        });
        Object.assign(h.server, { shouldUpgradeCallback: () => true, keepAliveTimeout: 20, keepAliveTimeoutBuffer: 0 });
        const get = (n: number, headers = '') => `GET /?n=${n} HTTP/1.1\r\nHost: a\r\n${headers}\r\n`;
        expect(await raw(h, get(1) + get(2, 'Connection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAA\r\n')))
            .toMatch(/answer 1[^]*answer 2/);
    });

    test('a handshake sent behind an unanswered request waits for its turn', async () => {
        let leftBehind: number[] = [];
        const h = await boot(pkg, ({ app, mount }) => {
            app.get('/slow', (_q: any, res: any) => setTimeout(() => res.send('slow'), 40));
            mount('/chat').WS({
                open(c: any) {
                    leftBehind = ['drain', 'timeout'].map((event) => c.ws._socket.listenerCount(event));
                    c.close(4000);
                },
            });
        }, { closeTimeout: 40 });
        const slow = 'GET /slow HTTP/1.1\r\nHost: a\r\n\r\n';
        expect(await raw(h, slow + slow + handshake('/chat'))).toMatch(/200 OK[^]*slow[^]*200 OK[^]*slow[^]*101 Switching/);
        expect(leftBehind).toEqual([0, 0]);
    });

    test('a handshake whose body is still on its way is refused after the request before it has been answered', async () => {
        const h = await boot(pkg, ({ app, mount }) => {
            app.get('/slow', (_q: any, res: any) => setTimeout(() => res.send('slow'), 40));
            mount('/chat').WS(hello);
        });
        expect(await raw(h, `GET /slow HTTP/1.1\r\nHost: a\r\n\r\n${handshake('/chat', 'Content-Length: 5\r\n')}he`))
            .toMatch(/^HTTP\/1\.1 200 OK[^]*slow[^]*400 Bad Request/);
    });

    test('a handshake sent behind a large answer does not hold that answer up', async () => {
        const h = await boot(pkg, ({ app, mount }) => {
            app.get('/big', (_q: any, res: any) => Readable.from(Array(64).fill('#'.repeat(65536))).pipe(res));
            mount('/chat').WS({ open: (c: any) => c.close(4000) });
        }, { closeTimeout: 40 });
        const out = await raw(h, `GET /big HTTP/1.1\r\nHost: a\r\n\r\n${handshake('/chat')}`);
        expect(out.split('#').length - 1).toBe(64 * 65536);
        expect(out).toContain('HTTP/1.1 101 Switching');
    });

    test.each([
        ['leaves', []],
        ['has sent something else and leaves', ['\x81\x82\0\0\0\0hi']],
    ])('a client that %s while the answer ahead of its handshake is on its way frees everything', async (_n, more) => {
        const events: string[] = [];
        const h = await boot(pkg, ({ app, mount }) => {
            app.get('/events', (req: any, res: any) => {
                for (const [name, stream] of Object.entries({ req, res })) stream.on('close', () => events.push(name));
                res.write('data: 1');
            });
            mount('/chat').WS(hello);
        }, { handshakeTimeout: 100 });
        const s = tcp(h, `GET /events HTTP/1.1\r\nHost: a\r\n\r\n${handshake('/chat')}`);
        await new Promise((r) => s.once('data', r));
        for (const text of more) await new Promise((r) => s.write(text, 'latin1', r));
        await sleep(20);
        s.destroy();
        await until(() => events.length === 2);
        expect(events.sort()).toEqual(['req', 'res']);
        expect(await new Promise((r) => h.server.getConnections((_e, n) => r(n)))).toBe(0);
    });

    test('a malformed handshake is refused without opening', async () => {
        const opened = jest.fn();
        const h = await boot(pkg, ({ mount }) => mount('/chat').WS({ open: opened }));
        expect(await raw(h, 'GET /chat HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')).toMatch(/^HTTP\/1\.1 400/);
        expect(await raw(h, 'POST /chat HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')).toMatch(/^HTTP\/1\.1 405/);
        expect(await raw(h, handshake('/chat', 'Content-Length: 5\r\n') + 'hello')).toMatch(/^HTTP\/1\.1 400/);
        expect(opened).not.toHaveBeenCalled();
    });

    test('an HTTP answer that has not ended when handshakeTimeout passes is cut, and the log names the real cause', async () => {
        const h = await boot(pkg, ({ app }) => app.get('/events', (_q: any, res: any) => { res.write('data: 1'); }), { handshakeTimeout: 30 });
        expect(await raw(h, handshake('/events'))).toContain('data: 1');
        await until(() => h.log.Warn.mock.calls.length > 0);
        expect(h.log.Warn.mock.calls).toEqual([[expect.stringContaining('An HTTP handler answered the WebSocket request for /events')]]);
    });

    test('a middleware that takes longer than handshakeTimeout gets a 503, and its late answer is harmless', async () => {
        const late = jest.fn();
        const h = await boot(pkg, ({ app, mount }) => {
            app.use((_q: any, res: any) => setTimeout(() => { res.status(401).json({ error: 'late' }); late(); }, 80));
            mount('/chat').WS(hello);
        }, { handshakeTimeout: 30 });
        await expect(connect(h, '/chat')).rejects.toThrow('HTTP 503');
        expect(h.log.Warn).toHaveBeenCalledWith(expect.stringContaining('/chat'));
        await until(() => late.mock.calls.length === 1);
    });

    test('a middleware that answers and still calls next() does not open the connection', async () => {
        const opened = jest.fn();
        const h = await boot(pkg, ({ app, mount }) => {
            app.use((_q: any, res: any, next: any) => { res.status(401).send('no'); next(); });
            mount('/chat').WS({ open: opened });
        });
        await expect(connect(h, '/chat')).rejects.toThrow('HTTP 401 no');
        expect(opened).not.toHaveBeenCalled();
    });

    test.each([
        ['closes', (s: any) => s.end()],
        ['resets', (s: any) => s.resetAndDestroy()],
    ])('a client that %s the connection during the handshake is dropped', async (_n, leave) => {
        const events: string[] = [];
        const opened = jest.fn();
        let proceed: any;
        const h = await boot(pkg, ({ app, mount }) => {
            app.use((req: any, res: any, next: any) => {
                req.on('close', () => events.push('req'));
                res.on('close', () => events.push('res'));
                proceed = next;
            });
            mount('/chat').WS({ open: opened });
        }, { handshakeTimeout: 0 });
        const s = tcp(h, handshake('/chat'));
        await until(() => !!proceed);
        leave(s);
        await until(() => events.length === 2);
        proceed();
        await sleep(20);
        expect(events.sort()).toEqual(['req', 'res']);
        expect(opened).not.toHaveBeenCalled();
    });

    test('a client that is hanging up when the middleware calls next() has left and was not refused', async () => {
        const events: string[] = [];
        const opened = jest.fn();
        const h = await boot(pkg, ({ app, mount }) => {
            app.use((req: any, res: any, next: any) => {
                res.on('finish', () => events.push(`finish ${res.statusCode}`));
                res.on('close', () => events.push('close'));
                req.socket.once('end', () => next());
            });
            mount('/chat').WS({ open: opened });
        });
        tcp(h, handshake('/chat')).end();
        await until(() => events.includes('close'));
        await sleep(20);
        // 'finish' would tell the request log and metrics about an answer that nobody has sent.
        expect(events).toEqual(['close']);
        expect(opened).not.toHaveBeenCalled();
    });

    test('a large HTTP answer to a handshake arrives completely', async () => {
        const h = await boot(pkg, ({ app }) => {
            app.get('/big', (_q: any, res: any) => Readable.from(Array(64).fill('x'.repeat(65536))).pipe(res));
        });
        const error: Error = await connect(h, '/big').then(() => { throw new Error('opened'); }, (e) => e);
        expect(error.message.length).toBe('HTTP 200 '.length + 64 * 65536);
    });

    test('cookies set by middleware are part of the accepted handshake', async () => {
        const h = await boot(pkg, ({ app, mount }) => {
            app.use((_q: any, res: any, next: any) => { res.cookie('a', '1'); res.cookie('b', '2'); next(); });
            mount('/chat').WS(hello);
        });
        expect((await connect(h, '/chat')).headers['set-cookie']).toEqual(['a=1; Path=/', 'b=2; Path=/']);
    });

    test('response middleware sees the handshake finish as 101', async () => {
        const status = jest.fn();
        const h = await boot(pkg, ({ app, mount }) => {
            app.use((req: any, res: any, next: any) => {
                for (const e of ['finish', 'close']) res.on(e, () => status(e, res.statusCode));
                req.on('close', () => status('req close'));
                next();
            });
            mount('/chat').WS(hello);
        });
        await connect(h, '/chat');
        await until(() => status.mock.calls.length >= 3);
        await sleep(20); // each of them only once
        expect(status.mock.calls).toEqual([['finish', 101], ['close', 101], ['req close']]);
    });
});

test('WS() rejects bad arguments at declaration', async () => {
    await boot('express', ({ mount }) => {
        const m = mount('/chat');
        expect(() => m.WS(undefined)).toThrow('[kusto-socket]');
        expect(() => m.WS({})).toThrow('[kusto-socket]');
        expect(() => m.WS('live', { open() {} })).toThrow('[kusto-socket]');
    });
});

test.each([
    // origin, host, extra allowed origins, expected
    ['https://a.example', 'a.example', [], true],
    ['https://a.example', 'a.example:443', [], true],
    ['http://a.example:3000', 'a.example:3000', [], true],
    ['http://a.example:3000', 'a.example', [], false],
    ['https://a.example.evil.example', 'a.example', [], false],
    ['https://b.example', 'a.example', ['https://b.example/'], true],
    ['https://b.example', 'a.example', ['HTTPS://B.example:443'], true],
    ['http://b.example', 'a.example', ['https://b.example'], false],
    ['capacitor://localhost', 'a.example', ['capacitor://localhost'], true],
    ['https://b.example', 'a.example', '*', true],
    ['not a url', 'not a url', [], false],
    ['https://a.example', undefined, [], false],
])('origin %s at host %s with %p is allowed: %p', (origin, host, origins, expected) => {
    const req: any = { headers: { origin, host }, socket: {} };
    expect(isOriginAllowed(req, { get: () => () => false } as any, parseOrigins(origins))).toBe(expected);
});

test.each([
    // page, X-Forwarded-Proto from a trusted proxy, whether the server itself uses TLS, expected
    ['https://a.example', 'https', false, true],
    ['http://a.example', 'https', false, false],
    ['http://a.example', 'wss', false, false],
    ['http://a.example', 'https, http', false, false],
    ['http://a.example', undefined, true, false],
    ['https://a.example', undefined, true, true],
    ['http://a.example', 'http', true, true],
    // Without TLS on this side the page may still have it, because a proxy in between can end it and say nothing.
    ['https://a.example', undefined, false, true],
    ['https://a.example', 'http', false, true],
    ['http://a.example', undefined, false, true],
])('page %s, X-Forwarded-Proto %s, TLS %s: allowed %p', (origin, proto, encrypted, expected) => {
    const req: any = { headers: { origin, host: 'a.example', 'x-forwarded-proto': proto }, socket: { encrypted } };
    expect(isOriginAllowed(req, { get: () => () => true } as any, parseOrigins([]))).toBe(expected);
});

test.each([
    { origins: 'https://a.example' },
    { origins: ['a.example'] },
    { origins: ['https://*.a.example'] },
    { origins: ['https://a.example/path'] },
    { heartbeatInterval: Infinity },
    { handshakeTimeout: NaN },
    { closeTimeout: '5' },
    { maxPayload: -1 },
    { maxBuffered: 2 ** 31 },
])('socket(%p) is rejected', (options) => {
    expect(() => socket(options as any)).toThrow('[kusto-socket]');
});

test('a real problem is logged again after an hour, however many made-up ones came before', async () => {
    const h = await boot('express', ({ mount }) => mount('/chat').WS({ open() {} }));
    const refused = (origin: string) => expect(connect(h, '/chat', { origin })).rejects.toThrow('HTTP 403');
    for (let i = 0; i < 100; i++) await refused(`https://x${i}.example`);
    await refused('https://mine.example');
    expect(h.log.Warn).toHaveBeenCalledTimes(100);
    const later = Date.now() + 3_600_001;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => later);
    await refused('https://mine.example');
    await refused('https://mine.example');
    clock.mockRestore();
    expect(h.log.Warn).toHaveBeenCalledTimes(101);
    expect(h.log.Warn).toHaveBeenLastCalledWith(expect.stringContaining('https://mine.example'));
});

test('WS() appears in the API docs', async () => {
    const registerDocumentation = jest.fn();
    const ctx: any = { router: { get: jest.fn() }, registerDocumentation };
    socket().routerMethods!.WS(ctx, '/live', { open() {} }, { summary: 'Live prices' });
    expect(registerDocumentation).toHaveBeenCalledWith('GET', '/live', expect.objectContaining({ summary: 'Live prices', responses: { 101: expect.anything() } }));
});
