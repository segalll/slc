import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({ stdin: { contents: `
    export { Game } from './src/server/game.ts';
    export { GameSession } from './src/server/session.ts';
    export { Connection } from './src/client/connection.ts';
    export { MotionHistory } from './src/client/motion.ts';
    export { Renderer } from './src/client/render.ts';
    export { predictTrail } from './src/shared/movement.ts';
    export { decodeSnapshot } from './src/shared/protocol.ts';
    export { buildFieldSegments } from './src/shared/geometry.ts';
`, resolveDir: process.cwd() }, bundle: true, format: 'esm', write: false });
const { Game, GameSession, Connection, MotionHistory, Renderer, predictTrail, decodeSnapshot, buildFieldSegments } = await import(
    'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
);
const peer = { send() {}, close() {} };
const add = (game, id) => game.addPlayer(peer, id, id, '#abcdef');
function fixedSpawns(game, positions) {
    let i = 0;
    game.getSpawnPoint = () => [...positions[i++ % positions.length]];
}
function advance(game, first, last) {
    for (let tick = first; tick <= last; tick++) game.advance(tick * 1000 / 60);
}
function steer(game, id, direction, round = 1) {
    game.processInputs(id, { round, turns: [{ s: 1, d: direction, t: 0 }] });
}

test('a countdown spectator stays out until the following round', () => {
    const game = new Game(() => {});
    fixedSpawns(game, [[-0.7, 0], [0.7, 0]]);
    add(game, 'a'); add(game, 'b');
    game.startRound();
    add(game, 'spectator');
    steer(game, 'spectator', 1);
    advance(game, 0, 180);
    const state = game.getSync('spectator');
    assert.equal(state.playing, true);
    const spectator = state.players.find(p => p.name === 'spectator');
    assert.equal(spectator.dead, true);
    assert.deepEqual(spectator.segments, []);
    game.removePlayer('a'); game.removePlayer('b');
    advance(game, 181, 182);
    add(game, 'c'); game.startRound();
    assert.equal(game.getSync('spectator').players.find(p => p.name === 'spectator').dead, false);
});

test('settings take effect during countdown and play and survive a reconnect', () => {
    const events = [];
    const game = new Game((event, data) => events.push([event, data]));
    game.buildRandomObstacles = () => [[[-1, 0.5], [1, 0.5]]];
    game.buildRandomPortalPair = () => [[[0, 0.25], [0.1, 0.25]], [[0, -0.25], [0.1, -0.25]]];
    fixedSpawns(game, [[-0.7, 0], [0.7, 0]]);
    add(game, 'a'); add(game, 'b');
    game.startRound();
    game.updateSettings({ aspectRatio: 3 });
    assert.equal(game.getSync('a').settings.aspectRatio, 3);
    steer(game, 'a', 0); steer(game, 'b', 0);
    advance(game, 0, 180);
    const before = game.getSync('a');
    game.updateSettings({ lineWidth: 0.01, moveSpeed: 0.6, obstacles: true, portals: true });
    const active = game.getSync('b');
    assert.equal(active.round, before.round);
    assert.equal(active.playing, true);
    assert.equal(active.settings.lineWidth, 0.01);
    assert.equal(active.settings.moveSpeed, 0.6);
    assert.ok(active.world.length > 0);
    assert.equal(active.portals.length, 1);
    assert.deepEqual(events.slice(-2).map(([event]) => event), ['game_settings', 'world_state']);
    add(game, 'a');
    assert.deepEqual(game.getSync('a').settings, active.settings);
    game.updateSettings({ aspectRatio: -1, moveSpeed: 1.5 });
    assert.deepEqual(game.getSettings(), active.settings);
    game.updateSettings({ obstacles: false, maxPortals: 0 });
    advance(game, 181, 182);
    const after = game.getSync('b');
    assert.deepEqual(after.world, []);
    assert.deepEqual(after.portals, []);
    const y = state => state.players[0].segments[0][1][1];
    assert.ok(Math.abs(y(after) - y(before) - 2 * 0.6 / 60) < 1e-8);
});

test('a completed trail still blocks at its new width after a live arena resize', () => {
    const game = new Game(() => {});
    fixedSpawns(game, [[1.1, -0.05], [0.88, 0]]);
    add(game, 'a'); add(game, 'b');
    game.startRound();
    steer(game, 'a', 0); steer(game, 'b', 1);
    advance(game, 0, 200);
    game.processInputs('a', { round: 1, turns: [{ s: 2, d: 1, t: 200 }] });
    game.updateSettings({ aspectRatio: 5, lineWidth: 0.01 });
    advance(game, 201, 230);
    const [a, b] = game.getSync('b').players;
    assert.equal(a.dead, false);
    assert.equal(b.dead, true);
    assert.ok(Math.abs(b.segments[0][1][0] - 1.09) < 1e-8);
});

test('a late turn cannot rewind past a live speed change', () => {
    const game = new Game(() => {});
    fixedSpawns(game, [[0, 0], [-0.7, -0.7]]);
    add(game, 'a'); add(game, 'b');
    game.startRound();
    steer(game, 'a', 1); steer(game, 'b', 0);
    advance(game, 0, 200);
    const x = game.getSync('a').players[0].segments[0][1][0];
    game.updateSettings({ moveSpeed: 2 });
    advance(game, 201, 202);
    game.processInputs('a', { round: 1, turns: [{ s: 2, d: 0, t: 195 }] });
    assert.ok(Math.abs(game.getSync('a').players[0].segments[0][1][0] - x) < 1e-8);
});

test('shrinking the arena preserves trail coordinates in snapshots and reliable updates', () => {
    const game = new Game(() => {});
    const renderer = Object.create(Renderer.prototype);
    const rider = { motion: new MotionHistory() };
    Object.assign(renderer, { round: 1, aspectRatio: 1.5, indexToId: new Map([[0, 'a']]),
        players: new Map([['a', rider]]), uploadPlayerSegments() {} });
    let snapshot;
    game.addPlayer({ ...peer, send(event, data) {
        if (event === 'game_state') renderer.updateGameState(data);
        if (event === 'game_tail') snapshot = decodeSnapshot(data);
    } }, 'a', 'a', '#abcdef');
    add(game, 'b');
    fixedSpawns(game, [[1.1, 0], [0, 0]]);
    game.startRound();
    steer(game, 'a', 0); steer(game, 'b', 0);
    advance(game, 0, 190);
    game.updateSettings({ aspectRatio: 0.5 });
    renderer.aspectRatio = 0.5;
    advance(game, 191, 192);
    assert.equal(snapshot.players[0].dead, true);
    for (const trail of [snapshot.players[0].segments, rider.segments]) {
        assert.ok(trail.every(([start, end]) => Math.abs(start[0] - 1.1) < 0.0001 && Math.abs(end[0] - 1.1) < 0.0001));
        assert.equal(trail.length, 1);
    }
});

test('head-on riders die and tie regardless of join order', () => {
    for (const order of [['left', 'right'], ['right', 'left']]) {
        const deaths = [];
        const game = new Game((event, id) => { if (event === 'death') deaths.push(id); });
        order.forEach(id => add(game, id));
        fixedSpawns(game, order.map(id => [id === 'left' ? -0.1 : 0.1, 0]));
        game.startRound();
        steer(game, 'left', 1);
        steer(game, 'right', 3);
        advance(game, 0, 240);
        const state = game.getSync('left');
        assert.equal(state.playing, false);
        assert.deepEqual(deaths.sort(), ['left', 'right']);
        for (const p of state.players) {
            assert.equal(p.dead, true);
            assert.equal(p.score, 1);
        }
    }
});

test('perpendicular contact at low speed is independent of join order', () => {
    const results = [];
    for (const order of [['a', 'b'], ['b', 'a']]) {
        const game = new Game(() => {});
        game.updateSettings({ moveSpeed: 0.1, lineWidth: 0.001 });
        fixedSpawns(game, order.map(id => id === 'a' ? [-0.086, 0] : [0, -0.0853]));
        order.forEach(id => add(game, id));
        game.startRound();
        steer(game, 'a', 1); steer(game, 'b', 0);
        advance(game, 0, 250);
        const players = game.getSync('a').players.sort((a, b) => a.name.localeCompare(b.name));
        results.push(players.map(p => [p.dead, p.score]));
    }
    assert.deepEqual(results[0], results[1]);
    assert.ok(results[0].some(([dead]) => dead));
});

test('lost and reordered turns survive a same-round transport switch exactly once', t => {
    t.mock.method(globalThis, 'setInterval', () => 0);
    const handlers = new Map();
    const raw = { on: (e, f) => handlers.set(e, f), onAny() {} };
    const client = new Connection(raw);
    const game = new Game((event, data) => session.send(event, data));
    const session = new GameSession(game, 'a', 'a', '#abcdef');
    const inputs = [];
    const link = () => {
        const clientPeer = { close() {}, send(event, data) {
            const deliver = () => session.receive(serverPeer, { event, data });
            if (event === 'input') inputs.push(deliver);
            else deliver();
        } };
        const serverPeer = { close() {}, send(event, data) { client.receive({ event, data }, clientPeer); } };
        return serverPeer;
    };
    handlers.get('session')('session-a');
    const ws = link(), wt = link();
    session.attach(ws, 'websocket');
    add(game, 'b'); game.startRound();
    client.sendTurn(1, 0);
    session.attach(wt, 'webtransport');
    client.sendTurn(0, 0);
    assert.deepEqual(client.pendingTurns.map(x => x.s), [1, 2]);
    inputs.pop()();
    inputs.shift()();
    session.detach(wt);
    assert.deepEqual(client.pendingTurns, []);
    assert.equal(game.getSync('a').ack, 2);
    client.sendTurn(3, 0);
    inputs.pop()();
    advance(game, 0, 180);
    const state = game.getSync('a');
    assert.equal(state.ack, 3);
    assert.equal(state.players.find(p => p.name === 'a').direction, 3);
});

test('only the current session and round inherit turns entered during a disconnect', t => {
    t.mock.method(globalThis, 'setInterval', () => 0);
    const handlers = new Map();
    let receive;
    const raw = { connected: true, emit() {}, on: (e, f) => handlers.set(e, f), onAny: f => { receive = f; } };
    raw.volatile = raw;
    const client = new Connection(raw);
    handlers.get('session')('original');
    const sync = (connection, round, ack) => receive('sync', { connection, round, ack, self: 0, tick: 190 });
    sync(1, 1, 0);
    client.sendTurn(1, 180);
    handlers.get('disconnect')();
    client.sendTurn(0, 185);
    sync(2, 1, 1);
    assert.deepEqual(client.pendingTurns, [{ s: 2, d: 0, t: 185 }]);
    sync(3, 2, 0);
    assert.deepEqual(client.pendingTurns, []);
    client.sendTurn(3, 190);
    handlers.get('session')('new player');
    sync(1, 2, 0);
    client.sendTurn(0, 190);
    assert.deepEqual(client.pendingTurns, [{ s: 1, d: 0, t: 190 }]);
});

test('a delayed turn, reordered snapshots and a half-second outage converge on the wall', () => {
    const game = new Game(() => {});
    fixedSpawns(game, [[-0.7, 0.45], [1.2, -0.8]]);
    const arrivals = new Map();
    game.addPlayer({ ...peer, send(event, bytes) {
        if (event !== 'game_tail') return;
        const state = decodeSnapshot(bytes);
        if (state.tick % 5 === 0 || (state.tick >= 215 && state.tick < 245)) return;
        const delivery = state.tick + (state.tick % 3 === 0 ? 8 : 4);
        if (!arrivals.has(delivery)) arrivals.set(delivery, []);
        arrivals.get(delivery).push(state);
    } }, 'local', 'local', '#ff0000');
    add(game, 'other');
    game.startRound();
    steer(game, 'local', 1);
    steer(game, 'other', 3);
    const motion = new MotionHistory(), pending = [];
    const wall = [[-1.5, 1], [1.5, 1]];
    let local, remote, held, ack = 0, sawTurnRemotely = false;
    for (let tick = 0; tick <= 345; tick++) {
        if (tick === 202) pending.push({ s: 2, d: 0, t: 202 });
        if (tick === 208) game.processInputs('local', { round: 1, turns: pending });
        game.advance(tick * 1000 / 60);
        for (const state of arrivals.get(tick) ?? []) {
            const head = state.players[0];
            if (head && motion.snapshot(head, state.tick)) ack = state.ack;
        }
        if (!motion.head) continue;
        local = motion.head.dead ? motion.head.segments : predictTrail(motion.head,
            pending.filter(turn => turn.s > ack), tick, 0.3, 0.002, [[wall]]);
        remote = motion.trailAt(tick - 8);
        assert.ok(local.at(-1)[1][1] <= 0.9981);
        if (tick === 203) {
            assert.equal(local.length, 2, 'the rider sees the turn before it reaches the server');
            assert.equal(remote.length, 1, 'the observer still sees a straight trail');
        }
        if (remote.length === 2) sawTurnRemotely = true;
        if (tick === 238) held = local.at(-1)[1];
        if (tick === 243) assert.deepEqual(local.at(-1)[1], held);
    }
    const player = game.getSync('local').players[0];
    assert.equal(player.dead, true);
    assert.equal(sawTurnRemotely, true);
    assert.equal(ack, 2);
    for (const trail of [local, remote]) {
        assert.equal(trail.length, player.segments.length);
        const [x, y] = trail.at(-1)[1], end = player.segments.at(-1)[1];
        assert.ok(Math.hypot(x - end[0], y - end[1]) < 0.0001);
    }
});

test('the client preview and server agree on contact with a sloping arena wall', () => {
    const game = new Game(() => {});
    fixedSpawns(game, [[0.22, 0.55], [0, -0.25]]);
    game.updateSettings({ fieldShape: 'triangle', lineWidth: 0.02, moveSpeed: 1 });
    add(game, 'a'); add(game, 'b');
    game.startRound();
    steer(game, 'a', 0); steer(game, 'b', 0);
    advance(game, 0, 180);
    const before = game.getSync('a');
    const predicted = predictTrail({ ...before.players[0], tick: before.tick }, [], before.tick + 15, 1, 0.02,
        [buildFieldSegments(1.5, 'triangle')]);
    advance(game, 181, 195);
    const rider = game.getSync('a').players[0];
    assert.equal(rider.dead, true);
    assert.ok(Math.abs(predicted[0][1][1] - rider.segments[0][1][1]) < 1e-8);
});
