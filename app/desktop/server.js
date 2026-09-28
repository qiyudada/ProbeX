const { createAppServer } = require('./app-server');

const server = createAppServer();

server.start().then(() => {
  console.log(`probeX API listening on ${server.url}`);
  // Every route but /api/health requires this token -- these endpoints drive
  // real hardware, so the caller has to prove it is allowed to. Printed here
  // because an operator running this headlessly has no other way to learn it.
  console.log(`API token: ${server.token}`);
  console.log('Press Ctrl+C to stop.');
}).catch((error) => {
  console.error(`probeX API failed to start: ${error.message}`);
  process.exit(1);
});

function shutdown() {
  server.stop();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
