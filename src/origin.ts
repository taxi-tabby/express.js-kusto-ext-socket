import type { IncomingMessage } from 'http';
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
    // The same scheme on both sides makes `example.com` and `example.com:443` compare equal.
    return allowed.has(serialize(from)) || from.host === parseUrl(`${from.protocol}//${requestHost(req, app)}`)?.host;
}

/** Host the client asked for. A proxy's word counts only if the app trusts that proxy, as in Express. */
export function requestHost(req: IncomingMessage, app: Express): string {
    const forwarded = req.headers['x-forwarded-host'];
    if (forwarded && app.get('trust proxy fn')(req.socket.remoteAddress, 0)) {
        return String(forwarded).split(',')[0].trim();
    }
    return req.headers.host ?? '';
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
