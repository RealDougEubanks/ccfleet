'use strict';

// Server-Sent Events for the event feed: a cap on open connections, one
// shared heartbeat, and removal as soon as a client goes away.

const MAX_CLIENTS = 20;
// Under the 100-second idle limit of common proxies.
const HEARTBEAT_MS = 25 * 1000;
// A client this far behind is dropped; it reconnects with Last-Event-ID.
const MAX_BUFFERED_BYTES = 64 * 1024;

function createEventStream({ logger, maxClients = MAX_CLIENTS, heartbeatMs = HEARTBEAT_MS }) {
  const clients = new Set();
  let heartbeat = null;

  function remove(client) {
    if (!clients.delete(client)) return;
    if (!clients.size) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  }

  function write(client, text) {
    if (client.res.writableLength > MAX_BUFFERED_BYTES) {
      logger.warn({ event: 'event_stream_dropped', buffered: client.res.writableLength }, 'an event stream client fell too far behind');
      remove(client);
      client.res.destroy();
      return;
    }
    client.res.write(text);
  }

  const format = (event) => `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;

  // Opens a stream. `replay` is what the client missed; `gap` tells it that
  // more was missed than is replayed. Returns false when the cap is reached.
  function add(res, { matches, replay = [], gap = false }) {
    if (clients.size >= maxClients) return false;
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const client = { res, matches };
    clients.add(client);
    res.on('close', () => remove(client));
    res.on('error', (err) => {
      logger.debug({ event: 'event_stream_error', code: err.code }, 'event stream connection failed');
      remove(client);
    });
    res.write(': connected\n\n');
    if (gap) res.write('event: gap\ndata: {}\n\n');
    for (const event of replay) if (matches(event)) res.write(format(event));
    if (!heartbeat) {
      heartbeat = setInterval(() => { for (const c of clients) write(c, ': ping\n\n'); }, heartbeatMs);
      heartbeat.unref();
    }
    return true;
  }

  return {
    add,
    send(event) { for (const c of clients) if (c.matches(event)) write(c, format(event)); },
    size: () => clients.size,
    close() {
      for (const c of [...clients]) {
        remove(c);
        c.res.end();
      }
    },
  };
}

module.exports = { MAX_CLIENTS, createEventStream };
