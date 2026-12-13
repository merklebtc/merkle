import http from 'node:http';
import { LOG_PREFIX } from './brand.js';

// The port opens the moment the process starts. Requests that arrive while the app is still starting
// (a redeploy handing over) wait and are then served, so visitors never see an error page.
let handler = null;
const waiting = [];
const front = http.createServer((req, res) => {
  if (handler) return handler(req, res);
  waiting.push([req, res]);
  setTimeout(() => {
    const i = waiting.findIndex((w) => w[1] === res);
    if (i !== -1 && !handler) {
      waiting.splice(i, 1);
      res.writeHead(503, { 'retry-after': '5', 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end('starting');
    }
  }, 90_000).unref();
});
front.listen(Number(process.env.PORT || 3000));

let app;
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${LOG_PREFIX}${signal} received, shutting down`);
  const force = setTimeout(() => { console.error(LOG_PREFIX + 'shutdown timed out, exiting'); process.exit(1); }, 15_000);
  force.unref();
  try {
    if (app) await app.stop();
    await new Promise((resolve) => front.close(() => resolve()));
    process.exit(0);
  } catch (err) {
    console.error(LOG_PREFIX + 'shutdown error:', (err && err.message) || err);
    process.exit(1);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

try {
  const { createApp } = await import('./app.js');
  app = await createApp();
  await app.start();
  handler = app.handler;
  app.server = front;
  for (const [req, res] of waiting.splice(0)) handler(req, res);
  const port = front.address() ? front.address().port : app.config.port;
  console.log(`${LOG_PREFIX}listening on :${port} storage=${app.storage.kind} wallet=${app.sol ? 'set' : 'not set'}`);
} catch (err) {
  // A boot that cannot finish (for example a saved key that reads back wrong) stops here on purpose.
  console.error(LOG_PREFIX + 'could not start:', (err && err.message) || err);
  process.exit(1);
}
