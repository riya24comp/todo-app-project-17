const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PassThrough } = require('node:stream');
const Module = require('module');
const path = require('node:path');
const mongoose = require('mongoose');

const dispatchToExpress = (app, method, urlPath, headers = {}, bodyObj = null) => new Promise((resolve, reject) => {
  const socket = new PassThrough();
  socket.remoteAddress = '127.0.0.1';
  const req = new http.IncomingMessage(socket);
  req.method = method;
  req.url = urlPath;
  req.headers = {};
  for (const [k, v] of Object.entries(headers)) {
    req.headers[k.toLowerCase()] = v;
  }

  const rawBody = bodyObj !== null ? JSON.stringify(bodyObj) : '';
  if (bodyObj !== null && !req.headers['content-type']) {
    req.headers['content-type'] = 'application/json';
  }
  if (rawBody) {
    req.headers['content-length'] = String(Buffer.byteLength(rawBody));
  }

  const res = new http.ServerResponse(req);
  const chunks = [];
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);

  res.write = (chunk, encoding, cb) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding));
    return originalWrite(chunk, encoding, cb);
  };
  res.end = (chunk, encoding, cb) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding));
    const raw = Buffer.concat(chunks).toString('utf8');
    let json = null;
    try {
      json = raw ? JSON.parse(raw) : null;
    } catch (e) {
      json = null;
    }
    const outHeaders = {};
    for (const [hk, hv] of Object.entries(res.getHeaders())) {
      outHeaders[hk.toLowerCase()] = Array.isArray(hv) ? hv.join(', ') : String(hv);
    }
    resolve({ status: res.statusCode, headers: outHeaders, raw, json });
    return originalEnd(chunk, encoding, cb);
  };

  try {
    app(req, res);
    if (rawBody) req.push(rawBody);
    req.push(null);
  } catch (err) {
    reject(err);
  }
});

test('Real-package TimeSession schema parity & collection check against database/models/TimeSession.js', () => {
  const backendTimeSession = require('../models/TimeSession');
  const backendTask = require('../models/Task');
  const backendUser = require('../models/User');

  // Verify backend models register cleanly on the same Mongoose singleton without OverwriteModelError
  assert.equal(mongoose.models.TimeSession, backendTimeSession);
  assert.equal(mongoose.models.Task, backendTask);
  assert.equal(mongoose.models.User, backendUser);
  assert.equal(require('../models/TimeSession'), backendTimeSession);
  assert.equal(backendTimeSession.collection.collectionName, 'timesessions');

  // Load database/models/TimeSession.js against an isolated Mongoose instance (no shared DB connection)
  // to verify 100% schema & collection parity without modifying database/models/TimeSession.js
  const isolatedMongoose = new mongoose.Mongoose();
  const originalLoad = Module._load;
  const dbModelPath = path.resolve(__dirname, '../../database/models/TimeSession.js');
  delete require.cache[dbModelPath];

  Module._load = function (request, parent, isMain) {
    if (request === 'mongoose' && parent && parent.filename === dbModelPath) {
      return isolatedMongoose;
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  let dbTimeSession;
  try {
    dbTimeSession = require(dbModelPath);
  } finally {
    Module._load = originalLoad;
  }

  assert.equal(backendTimeSession.modelName, dbTimeSession.modelName);
  assert.equal(backendTimeSession.collection.collectionName, dbTimeSession.collection.collectionName);
  assert.deepEqual(backendTimeSession.schema.options.timestamps, dbTimeSession.schema.options.timestamps);
  assert.equal(backendTimeSession.schema.options.autoIndex, false);
  assert.equal(backendTimeSession.schema.indexes().length, 0);

  // Verify backend/models/Task.js has synchronized estimated_time matching database/models/Task.js
  const dbTaskPath = path.resolve(__dirname, '../../database/models/Task.js');
  delete require.cache[dbTaskPath];
  Module._load = function (request, parent, isMain) {
    if (request === 'mongoose' && parent && parent.filename === dbTaskPath) {
      return isolatedMongoose;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  let dbTask;
  try {
    dbTask = require(dbTaskPath);
  } finally {
    Module._load = originalLoad;
  }
  const bEst = backendTask.schema.path('estimated_time');
  const dEst = dbTask.schema.path('estimated_time');
  assert.ok(bEst, 'backend/models/Task.js must define estimated_time');
  assert.ok(dEst, 'database/models/Task.js must define estimated_time');
  assert.equal(bEst.instance, dEst.instance);
  assert.equal(bEst.options.default, dEst.options.default);

  const expectedFields = ['task_id', 'user_id', 'start_time', 'end_time', 'duration_minutes', 'status'];
  for (const field of expectedFields) {
    const bPath = backendTimeSession.schema.path(field);
    const dPath = dbTimeSession.schema.path(field);
    assert.ok(bPath, `Missing backend path ${field}`);
    assert.ok(dPath, `Missing database path ${field}`);
    assert.equal(bPath.instance, dPath.instance, `Type mismatch on ${field}`);
    assert.equal(Boolean(bPath.isRequired), Boolean(dPath.isRequired), `Required mismatch on ${field}`);
    assert.deepEqual(bPath.options.default, dPath.options.default, `Default mismatch on ${field}`);
    assert.equal(bPath.options.ref, dPath.options.ref, `Ref mismatch on ${field}`);
    assert.deepEqual(bPath.enumValues || [], dPath.enumValues || [], `Enum mismatch on ${field}`);
  }
});

test('Real-package runtime check: Express timer router, controller, server.js CORS PATCH, 503 before protect, and existing routes', async () => {
  // Ensure no database connection is attempted during smoke verification
  const prevPort = process.env.PORT;
  const prevMongo = process.env.MONGO_URI;
  const prevMongodb = process.env.MONGODB_URI;
  process.env.PORT = '0';
  delete process.env.MONGO_URI;
  delete process.env.MONGODB_URI;

  const timerCtrl = require('../controllers/timerController');
  for (const fnName of [
    'startTimer',
    'pauseTimer',
    'stopTimer',
    'editTimeEntry',
    'deleteTimeEntry',
    'getActiveTimer',
    'getSessionHistory',
    'getTaskSummary',
    'getTimeSummary'
  ]) {
    assert.equal(typeof timerCtrl[fnName], 'function');
  }

  const timerRouter = require('../routes/timer');
  const routeLayers = timerRouter.stack
    .filter((layer) => layer.route)
    .map((layer) => `${Object.keys(layer.route.methods).join(',').toUpperCase()} ${layer.route.path}`);
  assert.deepEqual(routeLayers, [
    'POST /start',
    'POST /pause',
    'POST /stop',
    'PATCH /edit',
    'DELETE /delete',
    'GET /active',
    'GET /sessions',
    'GET /summary',
    'GET /summary/:taskId'
  ]);

  const { app, server } = require('../server');
  assert.equal(typeof app, 'function');

  try {
    // 1. Verify CORS preflight allows PATCH on /api/timer/edit
    const corsPreflight = await dispatchToExpress(app, 'OPTIONS', '/api/timer/edit', {
      Origin: 'http://localhost:3000',
      'Access-Control-Request-Method': 'PATCH'
    });
    assert.equal(corsPreflight.status, 204);
    assert.match(corsPreflight.headers['access-control-allow-methods'] || '', /\bPATCH\b/);

    // 2. Verify all timer endpoints (including Phase 4 reporting routes) fail fast with 503 BEFORE protect when DB is down
    for (const checkPath of [
      '/api/timer/active',
      '/api/timer/sessions',
      '/api/timer/summary?range=daily',
      '/api/timer/summary/67a1f0c2e4b0a123456789ab'
    ]) {
      const timerDbDown = await dispatchToExpress(app, 'GET', checkPath, {
        Authorization: 'Bearer any-token-should-not-hit-db-when-disconnected'
      });
      assert.equal(timerDbDown.status, 503, `Expected 503 on ${checkPath}`);
      assert.equal(timerDbDown.json.message, 'Database connection is unavailable');
    }

    // 3. Verify existing /api/health endpoint works
    const health = await dispatchToExpress(app, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');
    assert.equal(health.json.database, 'disconnected');

    // 4. Verify existing /api/tasks still enforces protect (401 when token missing)
    const tasksNoAuth = await dispatchToExpress(app, 'GET', '/api/tasks');
    assert.equal(tasksNoAuth.status, 401);

    // 5. Verify existing /api/admin/users still enforces protect (401 when token missing)
    const adminNoAuth = await dispatchToExpress(app, 'GET', '/api/admin/users');
    assert.equal(adminNoAuth.status, 401);

    // 6. Verify /api/auth/login validates missing credentials (400 without hitting DB)
    const loginValidation = await dispatchToExpress(app, 'POST', '/api/auth/login', {}, {});
    assert.equal(loginValidation.status, 400);

    // 7. Verify 404 handler still catches unknown API routes
    const unknownRoute = await dispatchToExpress(app, 'GET', '/api/does-not-exist');
    assert.equal(unknownRoute.status, 404);
  } finally {
    if (server && server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (prevPort === undefined) delete process.env.PORT;
    else process.env.PORT = prevPort;
    if (prevMongo !== undefined) process.env.MONGO_URI = prevMongo;
    if (prevMongodb !== undefined) process.env.MONGODB_URI = prevMongodb;
  }
});
