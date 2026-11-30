import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Loopback proxy in front of Ollama. Claude Code never sends
 * `thinking: {type:"disabled"}`, so reasoning models think for tens of seconds
 * per turn; Ollama honors the field when present. Everything is forwarded
 * unchanged except a `POST /v1/messages` JSON body, which gets thinking disabled.
 */
export async function startOllamaShim(opts: {
  upstream: string;
  port?: number;
}): Promise<{ url: string; close(): Promise<void> }> {
  const up = new URL(opts.upstream);
  const server = createServer((req, res) => {
    // DNS-rebinding guard: we rewrite Host for upstream, so check it here.
    const port = (server.address() as AddressInfo | null)?.port;
    const host = req.headers.host;
    if (
      req.headers.origin !== undefined ||
      (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)
    ) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('ollama shim: forbidden');
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      const path = (req.url ?? '/').split('?')[0];
      if (req.method === 'POST' && path === '/v1/messages' && body.length > 0) {
        try {
          const j = JSON.parse(body.toString('utf8'));
          if (j && typeof j === 'object' && !Array.isArray(j)) {
            j.thinking = { type: 'disabled' };
            body = Buffer.from(JSON.stringify(j));
          }
        } catch {
          /* non-JSON body: pass through untouched */
        }
      }
      const headers = { ...req.headers, host: up.host, 'content-length': String(body.length) };
      delete headers['transfer-encoding'];
      const out = httpRequest(
        {
          hostname: up.hostname,
          port: up.port || 80,
          method: req.method,
          path: req.url,
          headers,
        },
        (ures) => {
          res.writeHead(ures.statusCode ?? 502, ures.headers);
          ures.pipe(res);
          ures.on('error', () => res.destroy());
        },
      );
      out.on('error', (e) => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end(`ollama shim: upstream error: ${e.message}`);
      });
      res.on('close', () => out.destroy());
      out.end(body);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
