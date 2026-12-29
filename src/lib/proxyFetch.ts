import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

// Zero-dependency HTTPS client over HTTP(S) CONNECT and SOCKS5 proxies,
// plus a Geo-IP / connectivity probe for verifying region bypass.

export interface ProxyHttpResponse {
  statusCode: number;
  body: string;
}

export interface ProxyGeoResult {
  ok: boolean;
  ip: string | null;
  country: string | null;
  countryCode: string | null;
  city: string | null;
  isp: string | null;
  latencyMs: number;
  proxy: string | null;
  error?: string;
}

/** Normalize + validate a proxy URL. Returns the canonical URL or throws.
 *  Accepts "http://host:port", "socks5://user:pass@host:1080", or bare
 *  "host:port" (treated as http). */
export function normalizeProxyUrl(raw: string | null | undefined): string | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    throw new Error(`Proxy không hợp lệ: "${s}" — dạng đúng: http://[user:pass@]host:port hoặc socks5://host:port`);
  }
  if (!['http:', 'https:', 'socks4:', 'socks5:'].includes(u.protocol)) {
    throw new Error(`Proxy scheme "${u.protocol}" không hỗ trợ — dùng http, https, socks4 hoặc socks5`);
  }
  if (!u.hostname) throw new Error(`Proxy thiếu host: "${s}"`);
  return u.toString();
}

function defaultPortFor(protocol: string): number {
  if (protocol === 'https:') return 443;
  if (protocol === 'socks4:' || protocol === 'socks5:') return 1080;
  return 8080;
}

/** Establish an HTTP(S) CONNECT tunnel to targetHost:targetPort. */
function openHttpConnectTunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  ca?: string[],
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const port = proxy.port ? Number(proxy.port) : defaultPortFor(proxy.protocol);
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    };
    if (proxy.username || proxy.password) {
      const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
    }

    const transport = proxy.protocol === 'https:' ? https : http;
    const req = transport.request({
      host: proxy.hostname,
      port,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
      ...(proxy.protocol === 'https:' && ca ? { ca } : {}),
    });

    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT từ chối (HTTP ${res.statusCode})`));
        return;
      }
      resolve(socket);
    });
    req.once('timeout', () => {
      req.destroy();
      reject(new Error(`Proxy CONNECT timeout (${timeoutMs}ms)`));
    });
    req.once('error', (err) => reject(new Error(`Lỗi kết nối proxy: ${err.message}`)));
    req.end();
  });
}

/** Read exactly `n` bytes from a TCP socket before `deadline`. */
function readExact(socket: net.Socket, n: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('SOCKS5 handshake timeout'));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length >= n) {
        const out = buf.subarray(0, n);
        const rest = buf.subarray(n);
        cleanup();
        if (rest.length > 0) socket.unshift(rest);
        resolve(out);
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('SOCKS5 socket đóng sớm'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onErr);
      socket.off('close', onClose);
    };

    socket.on('data', onData);
    socket.once('error', onErr);
    socket.once('close', onClose);
  });
}

/** Establish a SOCKS5 TCP tunnel to targetHost:targetPort (RFC 1928 + 1929). */
async function openSocks5Tunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  const port = proxy.port ? Number(proxy.port) : 1080;
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect({ host: proxy.hostname, port });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error(`SOCKS5 connect timeout (${timeoutMs}ms)`));
    }, timeoutMs);
    s.once('connect', () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.once('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Lỗi kết nối SOCKS5: ${err.message}`));
    });
  });

  try {
    const hasAuth = Boolean(proxy.username || proxy.password);
    // Greeting: VER=5, NMETHODS, METHODS (0x00 no-auth, 0x02 user/pass)
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const greet = await readExact(socket, 2, timeoutMs);
    if (greet[0] !== 0x05) throw new Error('Proxy không phải SOCKS5');
    if (greet[1] === 0xff) throw new Error('SOCKS5 từ chối phương thức xác thực');

    if (greet[1] === 0x02) {
      const user = Buffer.from(decodeURIComponent(proxy.username), 'utf8');
      const pass = Buffer.from(decodeURIComponent(proxy.password), 'utf8');
      if (user.length > 255 || pass.length > 255) throw new Error('Thông tin đăng nhập SOCKS5 quá dài');
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const auth = await readExact(socket, 2, timeoutMs);
      if (auth[1] !== 0x00) throw new Error('Sai username/password SOCKS5');
    }

    // Request: VER=5, CMD=1 (CONNECT), RSV=0, ATYP=3 (DOMAINNAME)
    const hostBuf = Buffer.from(targetHost, 'utf8');
    if (hostBuf.length > 255) throw new Error('Target host quá dài');
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));

    const head = await readExact(socket, 4, timeoutMs);
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT thất bại (mã 0x${head[1].toString(16)})`);
    }
    const atyp = head[3];
    if (atyp === 0x01) await readExact(socket, 4 + 2, timeoutMs);
    else if (atyp === 0x04) await readExact(socket, 16 + 2, timeoutMs);
    else if (atyp === 0x03) {
      const lenBuf = await readExact(socket, 1, timeoutMs);
      await readExact(socket, lenBuf[0] + 2, timeoutMs);
    }
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

/** Perform an HTTPS GET request directly or through an HTTP/HTTPS/SOCKS5 proxy. */
export async function httpsGetViaProxy(options: {
  url: string;
  proxy?: string | null;
  headers?: Record<string, string>;
  timeoutMs?: number;
  ca?: string[];
}): Promise<ProxyHttpResponse> {
  const target = new URL(options.url);
  const targetPort = target.port ? Number(target.port) : 443;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const proxyRaw = (options.proxy || '').trim();

  let tunnelSocket: net.Socket | null = null;
  if (proxyRaw) {
    const proxy = new URL(proxyRaw);
    if (proxy.protocol === 'socks5:') {
      tunnelSocket = await openSocks5Tunnel(proxy, target.hostname, targetPort, timeoutMs);
    } else if (proxy.protocol === 'http:' || proxy.protocol === 'https:') {
      tunnelSocket = await openHttpConnectTunnel(proxy, target.hostname, targetPort, timeoutMs, options.ca);
    } else {
      throw new Error(`Giao thức proxy ${proxy.protocol} chưa hỗ trợ kiểm tra trực tiếp (dùng http/https/socks5)`);
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err: Error | null, value?: ProxyHttpResponse) => {
      if (settled) return;
      settled = true;
      if (err) {
        tunnelSocket?.destroy();
        reject(err);
      } else {
        resolve(value!);
      }
    };

    const reqOpts: https.RequestOptions = {
      hostname: target.hostname,
      port: targetPort,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      ca: options.ca,
      headers: options.headers,
      timeout: timeoutMs,
      ...(tunnelSocket
        ? {
            createConnection: () =>
              tls.connect({
                socket: tunnelSocket!,
                servername: target.hostname,
                ca: options.ca,
              }),
          }
        : {}),
    };

    const req = https.request(reqOpts, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => done(null, { statusCode: res.statusCode ?? 0, body }));
    });

    req.on('error', (err) => done(err));
    req.on('timeout', () => {
      req.destroy();
      done(new Error(`Timeout ${timeoutMs}ms`));
    });
    req.end();
  });
}

/** Check egress IP & country directly or through the given proxy URL. */
export async function checkProxyGeo(proxy?: string | null, ca?: string[]): Promise<ProxyGeoResult> {
  const started = Date.now();
  const normalized = proxy ? normalizeProxyUrl(proxy) : null;
  const probes = [
    {
      url: 'https://ipwho.is/',
      parse: (j: any) =>
        j && j.ip
          ? {
              ip: String(j.ip),
              country: j.country ? String(j.country) : null,
              countryCode: j.country_code ? String(j.country_code) : null,
              city: j.city ? String(j.city) : null,
              isp: j.connection?.isp ? String(j.connection.isp) : j.connection?.org ? String(j.connection.org) : null,
            }
          : null,
    },
    {
      url: 'https://ipinfo.io/json',
      parse: (j: any) =>
        j && j.ip
          ? {
              ip: String(j.ip),
              country: j.country ? String(j.country) : null,
              countryCode: j.country ? String(j.country) : null,
              city: j.city ? String(j.city) : null,
              isp: j.org ? String(j.org) : null,
            }
          : null,
    },
  ];

  let lastErr = 'Không kiểm tra được IP';
  for (const probe of probes) {
    try {
      const res = await httpsGetViaProxy({
        url: probe.url,
        proxy: normalized,
        headers: {
          'User-Agent': 'muse-gateway/1.0',
          Accept: 'application/json',
        },
        timeoutMs: 10_000,
        ca,
      });
      if (res.statusCode !== 200) {
        lastErr = `HTTP ${res.statusCode}`;
        continue;
      }
      const parsed = probe.parse(JSON.parse(res.body));
      if (parsed) {
        return {
          ok: true,
          ...parsed,
          latencyMs: Date.now() - started,
          proxy: normalized,
        };
      }
    } catch (err: any) {
      lastErr = err?.message || String(err);
    }
  }

  return {
    ok: false,
    ip: null,
    country: null,
    countryCode: null,
    city: null,
    isp: null,
    latencyMs: Date.now() - started,
    proxy: normalized,
    error: lastErr,
  };
}
