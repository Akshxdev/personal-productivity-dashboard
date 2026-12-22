/**
 * Loopback E2EE sync relay harness for Playwright browser gates.
 *
 * Runs the real production `MailboxCore` + `handleRelayFetch` from
 * `sync-relay/src/core.ts` over Node's built-in `node:sqlite` (`DatabaseSync`)
 * and a minimal zero-dependency RFC 6455 WebSocket upgrade adapter.
 *
 * Zero runtime dependencies; used exclusively by `tests/e2e/serve.mjs`.
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { handleRelayFetch, MailboxCore } from '../../sync-relay/src/core.ts';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const MAX_WS_BUFFER_BYTES = 1024 * 1024;

function createNodeSqlStorage(db) {
  return {
    exec(query, ...bindings) {
      const stmt = db.prepare(query);
      const upper = query.trimStart().toUpperCase();
      if (upper.startsWith('SELECT') || upper.startsWith('PRAGMA') || upper.startsWith('WITH')) {
        const rows = stmt.all(...bindings);
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) throw new Error(`Expected 1 row, got ${rows.length}`);
            return rows[0];
          },
        };
      }
      stmt.run(...bindings);
      return {
        toArray: () => [],
        one: () => {
          throw new Error('No rows returned');
        },
      };
    },
  };
}

function encodeWsFrame(opcode, payloadBuffer) {
  const len = payloadBuffer.byteLength;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuffer]);
}

function encodeCloseFrame(code = 1000, reason = '') {
  const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
  const payload = Buffer.allocUnsafe(2 + reasonBuf.byteLength);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeWsFrame(0x08, payload);
}

class NodeRelayWebSocket {
  constructor() {
    this.socket = null;
    this.attachment = undefined;
    this.closed = false;
    this.onDispose = null;
    this.buffer = Buffer.alloc(0);
    this.pendingSend = [];
  }

  attach(socket, onDispose) {
    this.socket = socket;
    this.onDispose = onDispose;
    socket.setNoDelay?.(true);

    for (const data of this.pendingSend.splice(0)) {
      this.send(data);
    }

    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => this.#cleanup());
    socket.on('error', () => this.#cleanup());
  }

  #cleanup() {
    if (this.closed) return;
    this.closed = true;
    this.onDispose?.();
  }

  #onData(chunk) {
    if (this.closed || !this.socket) return;
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (this.buffer.byteLength > MAX_WS_BUFFER_BYTES) {
      this.close(1009, 'message too big');
      return;
    }

    while (this.buffer.byteLength >= 2) {
      const byte0 = this.buffer[0];
      const byte1 = this.buffer[1];
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.byteLength < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.byteLength < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_BUFFER_BYTES)) {
          this.close(1009, 'message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      const totalLen = offset + maskBytes + payloadLen;
      if (this.buffer.byteLength < totalLen) return;

      const payload = Buffer.from(this.buffer.subarray(offset + maskBytes, totalLen));
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.byteLength; i += 1) {
          payload[i] ^= mask[i & 3];
        }
      }
      this.buffer = this.buffer.subarray(totalLen);

      if (opcode === 0x08) {
        // Close handshake
        if (!this.closed && !this.socket.destroyed) {
          try {
            this.socket.write(encodeCloseFrame(1000, ''));
          } catch {
            // Socket already closing.
          }
          this.socket.end();
        }
        this.#cleanup();
        return;
      }
      if (opcode === 0x09) {
        // Protocol ping -> pong
        if (!this.closed && !this.socket.destroyed) {
          try {
            this.socket.write(encodeWsFrame(0x0a, payload));
          } catch {
            // Ignore write errors.
          }
        }
        continue;
      }
      if (opcode === 0x01 && payload.toString('utf8') === 'ping') {
        // Match Cloudflare DO auto-response (`ping` -> `pong`).
        this.send('pong');
      }
    }
  }

  send(data) {
    if (this.closed) throw new Error('WebSocket is closed');
    if (!this.socket) {
      this.pendingSend.push(String(data));
      return;
    }
    if (this.socket.destroyed) {
      this.#cleanup();
      return;
    }
    const payload = Buffer.from(String(data), 'utf8');
    this.socket.write(encodeWsFrame(0x01, payload));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    const socket = this.socket;
    this.onDispose?.();
    if (!socket || socket.destroyed) return;
    try {
      socket.write(encodeCloseFrame(code, reason));
    } catch {
      // Ignore write failures while closing.
    }
    try {
      socket.end();
    } catch {
      socket.destroy();
    }
  }

  serializeAttachment(value) {
    this.attachment = value;
  }

  deserializeAttachment() {
    return this.attachment;
  }
}

function toWebHeaders(nodeHeaders) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.byteLength;
      if (total > MAX_HTTP_BODY_BYTES) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function writeRawHttpError(socket, status, statusText, contentType, body) {
  const buf = Buffer.from(body, 'utf8');
  socket.write(
    `HTTP/1.1 ${status} ${statusText}\r\n` +
      `Content-Type: ${contentType}\r\n` +
      `Content-Length: ${buf.byteLength}\r\n` +
      `Connection: close\r\n\r\n`,
  );
  socket.end(buf);
}

/**
 * Create an isolated in-memory relay backed by `sync-relay/src/core.ts` and
 * `node:sqlite`. Supports same-origin `/api/sync/v1/...` and `/v1/...`.
 */
export function createRelayHarness() {
  /** @type {Map<string, { db: DatabaseSync, core: MailboxCore, sockets: Set<NodeRelayWebSocket> }>} */
  const mailboxes = new Map();

  function getMailboxRecord(mailboxId) {
    let record = mailboxes.get(mailboxId);
    if (record) return record;

    const db = new DatabaseSync(':memory:');
    const sockets = new Set();
    const wsFactory = {
      createPair() {
        const server = new NodeRelayWebSocket();
        return {
          client: server,
          server,
          accept() {
            sockets.add(server);
          },
        };
      },
      getWebSockets() {
        return [...sockets].filter((ws) => !ws.closed);
      },
    };
    const core = new MailboxCore({
      sql: createNodeSqlStorage(db),
      ws: wsFactory,
    });
    record = { db, core, sockets };
    mailboxes.set(mailboxId, record);
    return record;
  }

  const namespace = {
    getMailbox(mailboxId) {
      return {
        fetch: (request) => getMailboxRecord(mailboxId).core.fetch(request),
      };
    },
  };

  function isRelayPath(rawUrl) {
    const pathOnly = (rawUrl ?? '/').split('?')[0] ?? '/';
    return pathOnly.startsWith('/api/sync/') || pathOnly.startsWith('/v1/');
  }

  async function handleHttp(req, res) {
    const host = req.headers.host ?? '127.0.0.1';
    const url = `http://${host}${req.url ?? '/'}`;
    const method = req.method ?? 'GET';
    const headers = toWebHeaders(req.headers);

    let body = undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        const buf = await readBody(req);
        if (buf.byteLength > 0) body = buf;
      } catch {
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'chunk_too_large' }));
        return;
      }
    }

    const webReq = new Request(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });

    const webRes = await handleRelayFetch(webReq, namespace);
    const outHeaders = {};
    webRes.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    res.writeHead(webRes.status, outHeaders);
    const outBuf = Buffer.from(await webRes.arrayBuffer());
    res.end(outBuf);
  }

  async function handleUpgrade(req, socket) {
    socket.on('error', () => {
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    });
    if (!isRelayPath(req.url)) {
      socket.destroy();
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    if (typeof wsKey !== 'string' || !wsKey.trim()) {
      writeRawHttpError(
        socket,
        400,
        'Bad Request',
        'application/json; charset=utf-8',
        JSON.stringify({ error: 'missing_websocket_key' }),
      );
      return;
    }

    const host = req.headers.host ?? '127.0.0.1';
    const url = `http://${host}${req.url ?? '/'}`;
    const webReq = new Request(url, {
      method: req.method ?? 'GET',
      headers: toWebHeaders(req.headers),
    });

    const webRes = await handleRelayFetch(webReq, namespace);
    if (!webRes || webRes.status !== 101) {
      const status = webRes?.status ?? 500;
      const bodyText = webRes ? await webRes.text() : JSON.stringify({ error: 'upgrade_failed' });
      const contentType = webRes?.headers.get('content-type') ?? 'application/json; charset=utf-8';
      writeRawHttpError(socket, status, 'Upgrade Rejected', contentType, bodyText);
      return;
    }

    const accept = createHash('sha1').update(`${wsKey.trim()}${WS_MAGIC_GUID}`).digest('base64');
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
    ];
    const echoProto = webRes.headers?.get?.('Sec-WebSocket-Protocol');
    if (echoProto) {
      lines.push(`Sec-WebSocket-Protocol: ${echoProto}`);
    }
    lines.push('', '');
    socket.write(lines.join('\r\n'));

    const serverWs = webRes.webSocket;
    if (serverWs instanceof NodeRelayWebSocket) {
      serverWs.attach(socket, () => {
        for (const record of mailboxes.values()) {
          record.sockets.delete(serverWs);
        }
      });
    } else {
      socket.destroy();
    }
  }

  function close() {
    for (const record of mailboxes.values()) {
      for (const ws of [...record.sockets]) {
        ws.close(1001, 'server shutdown');
      }
      record.sockets.clear();
      try {
        record.db.close();
      } catch {
        // Already closed.
      }
    }
    mailboxes.clear();
  }

  return {
    isRelayPath,
    handleHttp,
    handleUpgrade,
    close,
  };
}
