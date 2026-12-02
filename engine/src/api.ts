/**
 * The read-only HTTP API the site polls. GET only, JSON, never cached.
 *   /api/token   /api/pulses (also /api/blasts)   /api/trades   /api/chart?since=   /health
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { log } from './log.ts';
import { chartPayload, pulsesPayload, tokenPayload, tradesPayload, type Snapshot } from './payload.ts';
import type { Store } from './store.ts';

export interface ApiSources {
  snapshot: () => Snapshot;
  store: Store;
  health: () => Record<string, unknown>;
}

export function startApi(port: number, corsOrigin: string, sources: ApiSources): Server {
  const allowed = corsOrigin === '*' ? null : corsOrigin.split(',').map((o) => o.trim().replace(/\/+$/, ''));

  const send = (req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void => {
    const origin = req.headers.origin;
    if (!allowed) res.setHeader('access-control-allow-origin', '*');
    else if (origin && allowed.includes(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
    }
    res.setHeader('access-control-allow-methods', 'GET, OPTIONS');
    res.setHeader('access-control-allow-headers', 'accept, content-type');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (status === 204) {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
  };

  const server = createServer((req, res) => {
    if (req.method === 'OPTIONS') return send(req, res, 204, null);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, 405, { error: 'Only GET is allowed.' });

    const url = new URL(req.url ?? '/', 'http://engine');
    const state = sources.store.state;
    try {
      switch (url.pathname) {
        case '/api/token':
          return send(req, res, 200, tokenPayload(sources.snapshot()));
        case '/api/pulses':
        case '/api/blasts':
          return send(req, res, 200, pulsesPayload(state.pulses));
        case '/api/trades':
          return send(req, res, 200, tradesPayload(state.index.trades));
        case '/api/chart': {
          const since = Number(url.searchParams.get('since') ?? 0);
          const snap = sources.snapshot();
          return send(
            req,
            res,
            200,
            chartPayload(state.index.points, state.pulses, Number.isFinite(since) ? since : 0, snap.priceQuote * snap.usdPerQuote, snap.now),
          );
        }
        case '/':
        case '/health':
          return send(req, res, 200, sources.health());
        default:
          return send(req, res, 404, { error: 'Not found.' });
      }
    } catch (error) {
      log.error('request failed', error);
      return send(req, res, 500, { error: 'Something went wrong reading the engine.' });
    }
  });

  server.listen(port, () => log.info(`API listening on port ${port}`));
  return server;
}
