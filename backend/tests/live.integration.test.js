const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, fork } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const MONGOD_PATH = 'C:\\Program Files\\MongoDB\\Server\\8.3\\bin\\mongod.exe';
const WORKER_PATH = path.resolve(__dirname, 'live.worker.js');

const getFreePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});

const waitForTcpPort = (port, timeoutMs = 15000) => new Promise((resolve, reject) => {
  const start = Date.now();
  const attempt = () => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    sock.once('connect', () => {
      sock.destroy();
      resolve();
    });
    sock.once('error', () => {
      sock.destroy();
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out waiting for port ${port}`));
      } else {
        setTimeout(attempt, 100);
      }
    });
  };
  attempt();
});

const spawnIsolatedMongod = async (dbPath, port) => {
  fs.mkdirSync(dbPath, { recursive: true });
  const proc = spawn(
    MONGOD_PATH,
    ['--dbpath', dbPath, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  await Promise.race([
    waitForTcpPort(port, 15000),
    new Promise((_, reject) => proc.once('exit', (code) => {
      reject(new Error(`mongod exited early with code ${code}: ${stderr}`));
    }))
  ]);

  return proc;
};

const spawnBackendWorker = ({ mongoUri, jwtSecret, port = 0 }) => new Promise((resolve, reject) => {
  const child = fork(WORKER_PATH, [], {
    env: {
      ...process.env,
      PORT: String(port),
      MONGO_URI: mongoUri,
      MONGODB_URI: mongoUri,
      JWT_SECRET: jwtSecret,
      JWT_EXPIRES_IN: '1d',
      NODE_ENV: 'test'
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });

  let boundPort = null;
  let dbConnected = false;
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  const timer = setTimeout(() => {
    child.kill('SIGTERM');
    reject(new Error(`Backend worker startup timed out. stderr=${stderr}`));
  }, 15000);

  child.on('message', (msg) => {
    if (msg.type === 'listening') boundPort = msg.port;
    if (msg.type === 'db_connected') {
      dbConnected = true;
      assert.equal(msg.host, '127.0.0.1');
    }
    if (boundPort && dbConnected) {
      clearTimeout(timer);
      resolve({
        child,
        port: boundPort,
        baseUrl: `http://127.0.0.1:${boundPort}/api`
      });
    }
  });

  child.once('exit', (code) => {
    if (!boundPort || !dbConnected) {
      clearTimeout(timer);
      reject(new Error(`Backend worker exited early (${code}): ${stderr}`));
    }
  });
});

const stopBackendWorker = (worker) => new Promise((resolve) => {
  if (!worker || !worker.child || worker.child.killed) return resolve();
  const timeout = setTimeout(() => {
    worker.child.kill('SIGKILL');
    resolve();
  }, 4000);
  worker.child.once('exit', () => {
    clearTimeout(timeout);
    resolve();
  });
  worker.child.kill('SIGTERM');
});

const apiCall = async (baseUrl, method, urlPath, { token, body } = {}) => {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) })
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { status: res.status, json, headers: res.headers };
};

test('Phase 6 Live MongoDB End-to-End Integration Suite', async (t) => {
  if (!fs.existsSync(MONGOD_PATH)) {
    throw new Error(`Isolated mongod binary not found at ${MONGOD_PATH}`);
  }

  const runId = crypto.randomBytes(4).toString('hex');
  const dbName = `taskflow_timer_test_${runId}`;
  const jwtSecret = crypto.randomBytes(32).toString('hex');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `taskflow_mongo_${runId}_`));
  const mongoPort = await getFreePort();
  const mongoUri = `mongodb://127.0.0.1:${mongoPort}/${dbName}`;

  let mongodProc = null;
  let worker1 = null;
  let worker2 = null;

  try {
    mongodProc = await spawnIsolatedMongod(tempDir, mongoPort);

    // Connect test-runner Mongoose client strictly to isolated local test DB
    await mongoose.connect(mongoUri, { autoIndex: false });
    assert.equal(mongoose.connection.host, '127.0.0.1');
    assert.equal(mongoose.connection.name, dbName);

    const Task = require('../models/Task');
    const TimeSession = require('../models/TimeSession');
    const User = require('../models/User');

    // Verify autoIndex: false prevented automatic TimeSession collection/index creation
    try {
      const preIndexes = await TimeSession.collection.indexes();
      assert.equal(preIndexes.length, 1);
    } catch (err) {
      assert.equal(err.code, 26); // NamespaceNotFound -> collection & indexes were not auto-created
    }

    // 5. Apply proposed indexes ONLY to isolated test database
    await TimeSession.collection.createIndex(
      { user_id: 1 },
      { name: 'uniq_running_timer_per_user', unique: true, partialFilterExpression: { status: 'running' } }
    );
    await TimeSession.collection.createIndex(
      { user_id: 1, task_id: 1, status: 1 },
      { name: 'idx_user_task_status' }
    );
    await TimeSession.collection.createIndex(
      { user_id: 1, start_time: -1 },
      { name: 'idx_user_start_desc' }
    );

    const indexes = await TimeSession.collection.indexes();
    const indexNames = indexes.map((idx) => idx.name);
    assert.ok(indexNames.includes('uniq_running_timer_per_user'));
    assert.ok(indexNames.includes('idx_user_task_status'));
    assert.ok(indexNames.includes('idx_user_start_desc'));
    const uniqIdx = indexes.find((idx) => idx.name === 'uniq_running_timer_per_user');
    assert.equal(uniqIdx.unique, true);
    assert.deepEqual(uniqIdx.partialFilterExpression, { status: 'running' });

    // Start two independent backend worker processes connected to the same isolated test DB
    worker1 = await spawnBackendWorker({ mongoUri, jwtSecret });
    worker2 = await spawnBackendWorker({ mongoUri, jwtSecret });

    // Verify partial unique index rejects raw duplicate 'running' insert with E11000
    const rawUserId = new mongoose.Types.ObjectId();
    const rawTaskId = new mongoose.Types.ObjectId();
    const rawS1 = await TimeSession.create({
      task_id: rawTaskId,
      user_id: rawUserId,
      start_time: new Date(),
      status: 'running'
    });
    await assert.rejects(
      () => TimeSession.create({
        task_id: rawTaskId,
        user_id: rawUserId,
        start_time: new Date(),
        status: 'running'
      }),
      (err) => err && err.code === 11000
    );
    await TimeSession.deleteOne({ _id: rawS1._id });

    // 4. Register and login User A & User B via actual HTTP endpoints
    const pw = 'TestPass!123';
    const regA = await apiCall(worker1.baseUrl, 'POST', '/auth/register', {
      body: { name: 'User A', email: `usera_${runId}@example.com`, password: pw }
    });
    assert.equal(regA.status, 201);
    const regB = await apiCall(worker1.baseUrl, 'POST', '/auth/register', {
      body: { name: 'User B', email: `userb_${runId}@example.com`, password: pw }
    });
    assert.equal(regB.status, 201);

    const loginA = await apiCall(worker1.baseUrl, 'POST', '/auth/login', {
      body: { email: `usera_${runId}@example.com`, password: pw }
    });
    assert.equal(loginA.status, 200);
    const tokenA = loginA.json.token;
    const userAId = loginA.json.user.id;

    const loginB = await apiCall(worker1.baseUrl, 'POST', '/auth/login', {
      body: { email: `userb_${runId}@example.com`, password: pw }
    });
    assert.equal(loginB.status, 200);
    const tokenB = loginB.json.token;

    // 8. Task CRUD regression with estimated_time (positive, zero, omitted, invalid, partial update)
    const tPos = await apiCall(worker1.baseUrl, 'POST', '/tasks', {
      token: tokenA,
      body: { title: 'Positive Estimate Task', estimated_time: 60 }
    });
    assert.equal(tPos.status, 201);
    assert.equal(tPos.json.estimated_time, 60);
    const taskA1 = tPos.json._id;

    const tZero = await apiCall(worker1.baseUrl, 'POST', '/tasks', {
      token: tokenA,
      body: { title: 'Zero Estimate Task', estimated_time: 0 }
    });
    assert.equal(tZero.status, 201);
    assert.equal(tZero.json.estimated_time, 0);
    const taskAZero = tZero.json._id;

    const tOmit = await apiCall(worker1.baseUrl, 'POST', '/tasks', {
      token: tokenA,
      body: { title: 'Omitted Estimate Task' }
    });
    assert.equal(tOmit.status, 201);
    assert.equal(tOmit.json.estimated_time, 0);

    // Insert a legacy-style Task directly into tasks collection WITHOUT estimated_time field
    const legacyInsert = await Task.collection.insertOne({
      user_id: new mongoose.Types.ObjectId(userAId),
      title: 'Legacy Missing Estimate Task',
      description: '',
      status: 'pending',
      priority: 'medium',
      created_at: new Date()
    });
    const taskAMissing = String(legacyInsert.insertedId);

    // Reject invalid estimated_time values on create
    for (const badEst of [-5, '30', true, null]) {
      const badCreate = await apiCall(worker1.baseUrl, 'POST', '/tasks', {
        token: tokenA,
        body: { title: 'Invalid', estimated_time: badEst }
      });
      assert.equal(badCreate.status, 400);
    }

    // Update title only -> preserves estimated_time = 60
    const updTitle = await apiCall(worker1.baseUrl, 'PUT', `/tasks/${taskA1}`, {
      token: tokenA,
      body: { title: 'Positive Estimate Updated' }
    });
    assert.equal(updTitle.status, 200);
    assert.equal(updTitle.json.estimated_time, 60);

    // Update estimated_time -> 90, then back to 60
    const updEst = await apiCall(worker1.baseUrl, 'PUT', `/tasks/${taskA1}`, {
      token: tokenA,
      body: { estimated_time: 90 }
    });
    assert.equal(updEst.status, 200);
    assert.equal(updEst.json.estimated_time, 90);
    await apiCall(worker1.baseUrl, 'PUT', `/tasks/${taskA1}`, {
      token: tokenA,
      body: { estimated_time: 60 }
    });

    // User B task & cross-user Task CRUD rejection
    const tUserB = await apiCall(worker1.baseUrl, 'POST', '/tasks', {
      token: tokenB,
      body: { title: 'User B Task', estimated_time: 30 }
    });
    assert.equal(tUserB.status, 201);
    const taskB1 = tUserB.json._id;

    const crossTaskUpd = await apiCall(worker1.baseUrl, 'PUT', `/tasks/${taskA1}`, {
      token: tokenB,
      body: { title: 'Hacked' }
    });
    assert.equal(crossTaskUpd.status, 404);

    // 7. Full HTTP Lifecycle: Start -> Pause -> Resume -> Stop -> History -> Edit -> Summary -> Delete -> Updated Summary
    const start1 = await apiCall(worker1.baseUrl, 'POST', '/timer/start', {
      token: tokenA,
      body: { task_id: taskA1 }
    });
    assert.equal(start1.status, 201);
    const s1Id = start1.json.session._id;
    assert.equal(start1.json.session.status, 'running');

    // Duplicate start & starting another task rejected with 409
    const dupStart = await apiCall(worker1.baseUrl, 'POST', '/timer/start', {
      token: tokenA,
      body: { task_id: taskA1 }
    });
    assert.equal(dupStart.status, 409);

    const otherTaskStart = await apiCall(worker1.baseUrl, 'POST', '/timer/start', {
      token: tokenA,
      body: { task_id: taskAZero }
    });
    assert.equal(otherTaskStart.status, 409);

    // Wait short real-time interval (~150ms) so duration > 0
    await new Promise((r) => setTimeout(r, 150));

    // Active timer recovery check + Backend Process Restart recovery!
    const activeBeforeRestart = await apiCall(worker1.baseUrl, 'GET', '/timer/active', { token: tokenA });
    assert.equal(activeBeforeRestart.status, 200);
    assert.equal(activeBeforeRestart.json.active_session._id, s1Id);
    assert.ok(activeBeforeRestart.json.current_elapsed_minutes > 0);

    await stopBackendWorker(worker1);
    worker1 = await spawnBackendWorker({ mongoUri, jwtSecret });

    const activeAfterRestart = await apiCall(worker1.baseUrl, 'GET', '/timer/active', { token: tokenA });
    assert.equal(activeAfterRestart.status, 200);
    assert.equal(activeAfterRestart.json.active_session._id, s1Id);
    assert.ok(activeAfterRestart.json.current_elapsed_minutes >= activeBeforeRestart.json.current_elapsed_minutes);

    // Pause session 1
    const pause1 = await apiCall(worker1.baseUrl, 'POST', '/timer/pause', {
      token: tokenA,
      body: { session_id: s1Id }
    });
    assert.equal(pause1.status, 200);
    assert.equal(pause1.json.session.status, 'paused');
    assert.ok(pause1.json.session.duration_minutes > 0);

    // Verify MongoDB persistence
    const dbS1 = await TimeSession.findById(s1Id).lean();
    assert.equal(dbS1.status, 'paused');
    assert.ok(dbS1.duration_minutes > 0);

    // Repeated pause rejected (409) & cross-user pause rejected (404)
    assert.equal((await apiCall(worker1.baseUrl, 'POST', '/timer/pause', { token: tokenA, body: { session_id: s1Id } })).status, 409);
    assert.equal((await apiCall(worker1.baseUrl, 'POST', '/timer/pause', { token: tokenB, body: { session_id: s1Id } })).status, 404);

    // Sit paused 150ms, then Resume -> creates new session ID & finalizes s1Id to completed
    await new Promise((r) => setTimeout(r, 150));
    const resume1 = await apiCall(worker1.baseUrl, 'POST', '/timer/start', {
      token: tokenA,
      body: { task_id: taskA1 }
    });
    assert.equal(resume1.status, 201);
    assert.equal(resume1.json.resumed, true);
    const s2Id = resume1.json.session._id;
    assert.notEqual(s2Id, s1Id);

    const dbS1AfterResume = await TimeSession.findById(s1Id).lean();
    assert.equal(dbS1AfterResume.status, 'completed');

    // Stale s1Id cannot mutate s2Id
    assert.equal((await apiCall(worker1.baseUrl, 'POST', '/timer/pause', { token: tokenA, body: { session_id: s1Id } })).status, 409);
    assert.equal((await apiCall(worker1.baseUrl, 'POST', '/timer/stop', { token: tokenA, body: { session_id: s1Id } })).status, 409);

    // Edit & delete blocked on running s2Id
    assert.equal((await apiCall(worker1.baseUrl, 'PATCH', '/timer/edit', {
      token: tokenA,
      body: { session_id: s2Id, start_time: '2026-12-03T08:00:00.000Z', end_time: '2026-12-03T08:15:00.000Z' }
    })).status, 409);
    assert.equal((await apiCall(worker1.baseUrl, 'DELETE', '/timer/delete', {
      token: tokenA,
      body: { session_id: s2Id }
    })).status, 409);

    await new Promise((r) => setTimeout(r, 120));

    // Stop s2Id
    const stop2 = await apiCall(worker1.baseUrl, 'POST', '/timer/stop', {
      token: tokenA,
      body: { session_id: s2Id }
    });
    assert.equal(stop2.status, 200);
    assert.equal(stop2.json.session.status, 'completed');
    assert.equal((await apiCall(worker1.baseUrl, 'POST', '/timer/stop', { token: tokenA, body: { session_id: s2Id } })).status, 409);

    // Stop while paused check (on taskAZero)
    const startZero = await apiCall(worker1.baseUrl, 'POST', '/timer/start', {
      token: tokenA,
      body: { task_id: taskAZero }
    });
    await new Promise((r) => setTimeout(r, 100));
    const pauseZero = await apiCall(worker1.baseUrl, 'POST', '/timer/pause', {
      token: tokenA,
      body: { session_id: startZero.json.session._id }
    });
    const pausedDur = pauseZero.json.session.duration_minutes;
    await new Promise((r) => setTimeout(r, 120));
    const stopZero = await apiCall(worker1.baseUrl, 'POST', '/timer/stop', {
      token: tokenA,
      body: { session_id: startZero.json.session._id }
    });
    assert.equal(stopZero.status, 200);
    assert.equal(stopZero.json.session.duration_minutes, pausedDur);

    // History retrieval & Edit completed s2Id
    const hist1 = await apiCall(worker1.baseUrl, 'GET', `/timer/sessions?task_id=${taskA1}&page=1&limit=10`, { token: tokenA });
    assert.equal(hist1.status, 200);
    assert.equal(hist1.json.sessions.length, 2);

    const editOk = await apiCall(worker1.baseUrl, 'PATCH', '/timer/edit', {
      token: tokenA,
      body: {
        session_id: s2Id,
        start_time: '2026-12-03T08:00:00.000Z',
        end_time: '2026-12-03T08:45:00.000Z',
        duration_minutes: 9999
      }
    });
    assert.equal(editOk.status, 200);
    assert.equal(editOk.json.session.duration_minutes, 45);

    // Overlap rejection on s1Id overlapping s2Id (08:00-08:45)
    const editOverlap = await apiCall(worker1.baseUrl, 'PATCH', '/timer/edit', {
      token: tokenA,
      body: {
        session_id: s1Id,
        start_time: '2026-12-03T08:30:00.000Z',
        end_time: '2026-12-03T09:00:00.000Z'
      }
    });
    assert.equal(editOverlap.status, 409);

    // Summary check after edit
    const sumBeforeDel = await apiCall(worker1.baseUrl, 'GET', `/timer/summary/${taskA1}`, { token: tokenA });
    assert.equal(sumBeforeDel.status, 200);
    assert.equal(sumBeforeDel.json.estimated_minutes, 60);
    assert.ok(sumBeforeDel.json.actual_minutes >= 45);

    // Delete s2Id & verify summary updates and taskA1 still exists
    assert.equal((await apiCall(worker1.baseUrl, 'DELETE', `/timer/delete?session_id=${s1Id}`, {
      token: tokenA,
      body: { session_id: s2Id }
    })).status, 400);

    const delOk = await apiCall(worker1.baseUrl, 'DELETE', '/timer/delete', {
      token: tokenA,
      body: { session_id: s2Id }
    });
    assert.equal(delOk.status, 200);
    assert.equal(delOk.json.deleted_session_id, s2Id);

    const sumAfterDel = await apiCall(worker1.baseUrl, 'GET', `/timer/summary/${taskA1}`, { token: tokenA });
    assert.equal(sumAfterDel.status, 200);
    assert.ok(sumAfterDel.json.actual_minutes < 1);
    assert.ok(await Task.findById(taskA1).lean()); // Task intact

    // Missing & Zero estimated_time summary checks
    const sumZero = await apiCall(worker1.baseUrl, 'GET', `/timer/summary/${taskAZero}`, { token: tokenA });
    assert.equal(sumZero.status, 200);
    assert.equal(sumZero.json.estimated_minutes, 0);
    assert.equal(sumZero.json.percent_used, null);

    const sumMissing = await apiCall(worker1.baseUrl, 'GET', `/timer/summary/${taskAMissing}`, { token: tokenA });
    assert.equal(sumMissing.status, 200);
    assert.equal(sumMissing.json.estimated_minutes, null);
    assert.equal(sumMissing.json.remaining_minutes, null);

    // 9. Cross-process concurrent start test against REAL MongoDB across worker1 and worker2!
    const [cw1, cw2] = await Promise.all([
      apiCall(worker1.baseUrl, 'POST', '/timer/start', { token: tokenA, body: { task_id: taskA1 } }),
      apiCall(worker2.baseUrl, 'POST', '/timer/start', { token: tokenA, body: { task_id: taskAZero } })
    ]);
    assert.deepEqual([cw1.status, cw2.status].sort(), [201, 409]);
    const winnerSession = cw1.status === 201 ? cw1.json.session : cw2.json.session;
    // Stop winner before fixture checks
    await apiCall(worker1.baseUrl, 'POST', '/timer/stop', {
      token: tokenA,
      body: { session_id: winnerSession._id }
    });

    // Controlled fixtures in isolated test DB for >2h warning, Asia/Kolkata midnight, week/month/year, DST, and deleted task
    const deletedTaskRes = await apiCall(worker1.baseUrl, 'POST', '/tasks', {
      token: tokenA,
      body: { title: 'Task To Delete' }
    });
    const deletedTaskId = deletedTaskRes.json._id;
    await TimeSession.create([
      {
        task_id: deletedTaskId,
        user_id: userAId,
        start_time: new Date('2026-11-29T23:30:00.000Z'),
        end_time: new Date('2026-11-30T00:30:00.000Z'),
        duration_minutes: 60,
        status: 'completed'
      },
      {
        task_id: taskA1,
        user_id: userAId,
        start_time: new Date('2026-10-15T18:00:00.000Z'), // 23:30 IST Oct 15
        end_time: new Date('2026-10-15T19:00:00.000Z'),   // 00:30 IST Oct 16
        duration_minutes: 60,
        status: 'completed'
      },
      {
        task_id: taskA1,
        user_id: userAId,
        start_time: new Date('2026-11-01T04:30:00.000Z'), // NY DST Fall-Back
        end_time: new Date('2026-11-01T08:30:00.000Z'),
        duration_minutes: 240,
        status: 'completed'
      },
      {
        task_id: taskA1,
        user_id: userAId,
        start_time: new Date(Date.now() - 130 * 60 * 1000), // > 2 hours running fixture
        end_time: null,
        duration_minutes: 0,
        status: 'running'
      }
    ]);

    // Delete task with historical session -> verify task deleted, session preserved, /sessions handles gracefully
    assert.equal((await apiCall(worker1.baseUrl, 'DELETE', `/tasks/${deletedTaskId}`, { token: tokenA })).status, 200);
    const histDeleted = await apiCall(worker1.baseUrl, 'GET', '/timer/sessions?page=1&limit=20', { token: tokenA });
    const orphanEntry = histDeleted.json.sessions.find((s) => String(s.task_id) === deletedTaskId);
    assert.ok(orphanEntry);
    assert.equal(orphanEntry.task_title, null);
    assert.equal(orphanEntry.task_deleted, true);

    // Two-hour warning check on /active
    const active2h = await apiCall(worker1.baseUrl, 'GET', '/timer/active', { token: tokenA });
    assert.equal(active2h.status, 200);
    assert.equal(active2h.json.exceeded_two_hours, true);

    // Daily & weekly Asia/Kolkata + DST summary checks against real MongoDB
    const istOct15 = await apiCall(worker1.baseUrl, 'GET', '/timer/summary?range=daily&date=2026-10-15&timezone=Asia/Kolkata', { token: tokenA });
    assert.equal(istOct15.status, 200);
    assert.equal(istOct15.json.total_minutes, 30);

    const istOct16 = await apiCall(worker1.baseUrl, 'GET', '/timer/summary?range=daily&date=2026-10-16&timezone=Asia/Kolkata', { token: tokenA });
    assert.equal(istOct16.status, 200);
    assert.equal(istOct16.json.total_minutes, 30);

    // Today (2026-12-03 IST) includes the >2h (130m) running session
    const istToday = await apiCall(worker1.baseUrl, 'GET', '/timer/summary?range=daily&timezone=Asia/Kolkata', { token: tokenA });
    assert.equal(istToday.status, 200);
    assert.ok(istToday.json.total_minutes >= 130);

    // Verify 2026-11-30 receives 30m from Nov 29-30 week-spanning fixture and zero-time days exist in weekly breakdown
    const nov30Week = await apiCall(worker1.baseUrl, 'GET', '/timer/summary?range=weekly&date=2026-11-30&timezone=UTC', { token: tokenA });
    assert.equal(nov30Week.status, 200);
    assert.equal(nov30Week.json.daily_breakdown.length, 7);
    assert.equal(nov30Week.json.daily_breakdown[0].total_minutes, 30);
    assert.equal(nov30Week.json.daily_breakdown[1].total_minutes, 0);

    const nyDst = await apiCall(worker1.baseUrl, 'GET', '/timer/summary?range=daily&date=2026-11-01&timezone=America/New_York', { token: tokenA });
    assert.equal(nyDst.status, 200);
    assert.equal(nyDst.json.total_minutes, 240);

    const invalidTz = await apiCall(worker1.baseUrl, 'GET', '/timer/summary?range=daily&timezone=Invalid/Zone', { token: tokenA });
    assert.equal(invalidTz.status, 400);

    // 9. Security: expired JWT, invalid JWT, missing JWT, invalid ObjectId, NoSQL injection
    const expiredToken = jwt.sign({ id: userAId, role: 'user' }, jwtSecret, { expiresIn: '-10s' });
    assert.equal((await apiCall(worker1.baseUrl, 'GET', '/timer/active')).status, 401);
    assert.equal((await apiCall(worker1.baseUrl, 'GET', '/timer/active', { token: 'invalid.jwt.token' })).status, 401);
    assert.equal((await apiCall(worker1.baseUrl, 'GET', '/timer/active', { token: expiredToken })).status, 401);
    assert.equal((await apiCall(worker1.baseUrl, 'GET', '/timer/summary/not-an-objectid', { token: tokenA })).status, 400);
    assert.equal((await apiCall(worker1.baseUrl, 'GET', '/timer/summary/67a1f0c2e4b0a123456789ab', { token: tokenA })).status, 404);
    assert.equal((await apiCall(worker1.baseUrl, 'GET', '/timer/sessions?status[$ne]=running', { token: tokenA })).status, 400);
    assert.equal((await apiCall(worker1.baseUrl, 'POST', '/timer/start', { token: tokenA, body: { task_id: { $ne: null } } })).status, 400);

    // DB unavailable -> 503 when isolated mongod shuts down
    await mongoose.disconnect();
    mongodProc.stdout?.destroy();
    mongodProc.stderr?.destroy();
    mongodProc.kill('SIGTERM');
    await new Promise((resolve) => {
      const tOut = setTimeout(() => { mongodProc.kill('SIGKILL'); resolve(); }, 3000);
      mongodProc.once('exit', () => { clearTimeout(tOut); resolve(); });
    });
    mongodProc = null;

    // Wait for worker1 Mongoose connection to register disconnected state
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const h = await apiCall(worker1.baseUrl, 'GET', '/health');
      if (h.json && h.json.database === 'disconnected') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const dbDownRes = await apiCall(worker1.baseUrl, 'GET', '/timer/active', { token: tokenA });
    assert.equal(dbDownRes.status, 503);
  } finally {
    await stopBackendWorker(worker1);
    await stopBackendWorker(worker2);

    // Verify exact generated DB name & localhost before cleanup
    if (mongodProc && mongoose.connection.readyState === 1 &&
        mongoose.connection.host === '127.0.0.1' &&
        mongoose.connection.name === dbName &&
        dbName.startsWith('taskflow_timer_test_')) {
      await mongoose.connection.dropDatabase().catch(() => {});
    }
    await mongoose.disconnect().catch(() => {});

    if (mongodProc) {
      mongodProc.stdout?.destroy();
      mongodProc.stderr?.destroy();
      mongodProc.kill('SIGKILL');
      await new Promise((resolve) => {
        const tOut = setTimeout(resolve, 2000);
        mongodProc.once('exit', () => { clearTimeout(tOut); resolve(); });
      });
    }

    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
