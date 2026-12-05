const mongoose = require('mongoose');
const { server } = require('../server');

// Report actual listening port once Express binds to 127.0.0.1/localhost
const notifyReady = () => {
  const addr = server.address();
  if (addr && process.send) {
    process.send({ type: 'listening', port: addr.port });
  }
};

if (server.listening) {
  notifyReady();
} else {
  server.once('listening', notifyReady);
}

// Wait until Mongoose connects (since server.js calls connectDB() asynchronously)
const checkDb = setInterval(() => {
  if (mongoose.connection.readyState === 1) {
    clearInterval(checkDb);
    if (process.send) {
      process.send({
        type: 'db_connected',
        host: mongoose.connection.host,
        name: mongoose.connection.name
      });
    }
  }
}, 25);

process.on('SIGTERM', async () => {
  clearInterval(checkDb);
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect().catch(() => {});
  process.exit(0);
});
