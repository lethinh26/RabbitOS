import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { isIP } from 'node:net';
import { AiError, type ProviderConfig, type ProviderTransport, type TransportRequest } from './types.js';

export interface ResolvedAddress { address: string; family: number }
export type DnsResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const p = address.split('.').map(Number);
    const a = p[0]!, b = p[1]!, c = p[2]!;
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  }
  if (family !== 6 || address.includes('%')) return false;
  // Permit only globally routed 2000::/3; reject special-use 2001::/23,
  // documentation and 6to4 (which can encode prohibited IPv4 addresses).
  const words = address.toLowerCase().split(':');
  const first = Number.parseInt(words[0] || '0', 16);
  const second = Number.parseInt(words[1] || '0', 16);
  return first >= 0x2000 && first <= 0x3fff &&
    !(first === 0x2001 && (second < 0x200 || second === 0xdb8)) &&
    first !== 0x2002 && first !== 0x3fff;
}

export function providerEndpoint(provider: ProviderConfig, path: TransportRequest['path'], devMockUrl?: string): { url: URL; mock: boolean } {
  let base: URL;
  try { base = new URL(provider.baseUrl); } catch { throw new AiError('SECURITY'); }
  const hostname = base.hostname.toLowerCase();
  if (base.username || base.password || base.hash || base.search || base.pathname.includes('%') ||
      hostname !== provider.approvedHost.toLowerCase() || hostname.endsWith('.')) throw new AiError('SECURITY');
  const mock = devMockUrl !== undefined && base.href === new URL(devMockUrl).href &&
    base.protocol === 'http:' && (hostname === '127.0.0.1' || hostname === '[::1]');
  if (!mock && (base.protocol !== 'https:' || base.port !== '' || isIP(hostname.replace(/^\[|\]$/g, '')) !== 0)) throw new AiError('SECURITY');
  if (!mock && (!hostname.includes('.') || hostname.endsWith('.local') || hostname.endsWith('.internal') || hostname.endsWith('.localhost'))) throw new AiError('SECURITY');
  base.pathname = base.pathname.replace(/\/+$/, '') + '/' + path;
  return { url: base, mock };
}

export async function resolvePublicAddress(hostname: string, resolver: DnsResolver): Promise<ResolvedAddress> {
  const addresses = await resolver(hostname).catch(() => { throw new AiError('UPSTREAM'); });
  if (!addresses.length || addresses.length > 32 || addresses.some(a => !isPublicAddress(a.address) || isIP(a.address) !== a.family)) throw new AiError('SECURITY');
  return addresses[0]!;
}

function retryAfter(header: string | undefined): number | undefined {
  if (!header) return undefined;
  const n = Number(header);
  const ms = Number.isFinite(n) ? n * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, Math.min(ms, 60_000)) : undefined;
}

/** HTTPS transport with one DNS resolution pinned for the socket, normal TLS hostname validation,
 * no proxy/redirect, bounded response, sanitized errors. HTTP is allowed only for the exact configured
 * loopback mock endpoint outside production. No network operation occurs at construction. */
export class OpenAICompatibleTransport implements ProviderTransport {
  private readonly resolver: DnsResolver;
  private readonly devMockUrl?: string;
  constructor(options: { resolver?: DnsResolver; devMockUrl?: string; environment?: 'development' | 'test' | 'production' } = {}) {
    this.resolver = options.resolver ?? (host => lookup(host, { all: true, verbatim: true }));
    if (options.devMockUrl && options.environment !== 'production' && process.env.NODE_ENV !== 'production' && (options.environment === 'test' || options.environment === 'development')) this.devMockUrl = options.devMockUrl;
  }
  async send(provider: ProviderConfig, input: TransportRequest): Promise<unknown> {
    const { url, mock } = providerEndpoint(provider, input.path, this.devMockUrl);
    if (mock && !provider.approvedScopes.every(scope => scope === 'synthetic')) throw new AiError('SECURITY');
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const pin = mock ? { address: hostname, family: isIP(hostname) } : await resolvePublicAddress(hostname, this.resolver);
    if (input.signal.aborted) throw new AiError('TIMEOUT');
    // Check approval/ACL after DNS resolution, immediately before opening a connection.
    await input.authorize();
    if (input.signal.aborted) throw new AiError('TIMEOUT');
    const body = Buffer.from(JSON.stringify(input.body), 'utf8');
    if (body.byteLength > 262_144 || /[\r\n]/.test(provider.credential) || provider.credential.length > 8192) throw new AiError('SECURITY');
    return new Promise((resolve, reject) => {
      const send = mock ? httpRequest : httpsRequest;
      const req = send(url, {
        method: 'POST', agent: false, family: pin.family,
        lookup: (_name, options, callback) => {
          // Node asks for all addresses in some connection modes; never resolve a second time.
          if (options.all) callback(null, [{ address: pin.address, family: pin.family }]);
          else callback(null, pin.address, pin.family);
        },
        ...(mock ? {} : { servername: hostname, rejectUnauthorized: true }),
        signal: input.signal,
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Content-Length': body.byteLength, Authorization: 'Bearer ' + provider.credential },
      }, res => {
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          res.destroy();
          reject(new AiError(status === 401 || status === 403 ? 'PROVIDER_AUTH' : status === 429 ? 'RATE_LIMITED' : status >= 500 ? 'UPSTREAM' : status >= 300 && status < 400 ? 'SECURITY' : 'UNSUPPORTED', retryAfter(res.headers['retry-after'])));
          return;
        }
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 524_288) { res.destroy(); reject(new AiError('INVALID_OUTPUT')); }
          else chunks.push(chunk);
        });
        res.on('error', () => reject(new AiError(input.signal.aborted ? 'TIMEOUT' : 'UPSTREAM')));
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { reject(new AiError('INVALID_OUTPUT')); }
        });
      });
      req.on('error', () => reject(new AiError(input.signal.aborted ? 'TIMEOUT' : 'UPSTREAM')));
      req.end(body);
    });
  }
}
