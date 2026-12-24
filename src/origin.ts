import type { IncomingMessage } from 'http';
import type { TLSSocket } from 'tls';
import type { Express } from 'express';

/** Origins as a browser would send them, or `'*'` for all. */
export type AllowedOrigins = ReadonlySet<string> | '*';

/** Read the `origins` option. A typo stops the boot here instead of refusing users later. */
export function parseOrigins(origins: unknown = []): AllowedOrigins {
    if (origins === '*') return '*';
    if (!Array.isArray(origins)) {
        throw new Error("[kusto-socket] origins must be an array such as ['https://example.com'], or '*'.");
    }
    return new Set(origins.map((entry) => {
        const url = parseUrl(entry);
        if (!url?.host || url.host.includes('*') || `${url.pathname}${url.search}${url.hash}`.length > 1) {
            throw new Error(`[kusto-socket] ${JSON.stringify(entry)} is not an origin. Use scheme and host only, such as 'https://example.com', without wildcards.`);
        }
        return serialize(url);
    }));
}

/**
 * Whether the page that opened this connection may use it. Browsers can send cookies along with a
 * cross-site WebSocket and do not apply CORS to it, so this check is what keeps other sites out.
 */
export function isOriginAllowed(req: IncomingMessage, app: Express, allowed: AllowedOrigins): boolean {
    const { origin } = req.headers;
    // Browsers always send it. Other clients could send anything they like, so checking them is pointless.
    if (allowed === '*' || origin === undefined) return true;
    const from = parseUrl(origin);
    if (!from?.host) return false; // includes "null", which sandboxed pages send
    if (allowed.has(serialize(from))) return true;
    const { secure, host } = requestAddress(req, app);
    // Without TLS on this side the scheme is unknown, because a proxy may have ended TLS. Then only the host counts.
    const own = parseUrl(`${secure ? 'https:' : from.protocol}//${host}`);
    return own !== undefined && serialize(from) === serialize(own);
}

/** What the client asked for. A proxy's word counts only if the app trusts that proxy, as in Express. */
export function requestAddress(req: IncomingMessage, app: Express): { secure: boolean; host: string } {
    const trusted: boolean = app.get('trust proxy fn')(req.socket.remoteAddress, 0);
    const forwarded = (name: string) => (trusted ? String(req.headers[name] ?? '').split(',')[0].trim() : '');
    const protocol = forwarded('x-forwarded-proto').toLowerCase();
    return {
        secure: protocol ? protocol === 'https' || protocol === 'wss' : (req.socket as TLSSocket).encrypted === true,
        host: forwarded('x-forwarded-host') || (req.headers.host ?? ''),
    };
}

function serialize(url: URL): string {
    return `${url.protocol}//${url.host}`;
}

function parseUrl(text: string): URL | undefined {
    try {
        return new URL(text);
    } catch {
        return undefined;
    }
}
