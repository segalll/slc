import { InputSequence, encodeSnapshot, snapshotHistory } from "../shared/protocol.js";
import type { Event, GameSync, Peer, HeadState } from "../shared/protocol.js";
import { canTurn, maxPredictionTicks, turnStart } from "../shared/movement.js";
import { coordToUint16, directionToVector, Direction, gameStatePacket, tickRate, uint16Max, worldStatePacket, isFieldShape } from "../shared/model.js";
import {
    buildFieldSegments,
    getFieldMinRadius,
    getPortalCapSegments,
    isPointInField,
    isSegmentInField,
    pointToSegmentDistanceSq,
    getLineCollision
} from "../shared/geometry.js";
import type { Point, Segment, PortalPair, PlayerInfo, GameSettings } from "../shared/model.js";

interface Player {
    id: string;
    index: number;
    name: string;
    color: [number, number, number];
    score: number;

    startingDirection: Direction | null;
    direction: Direction;
    segments: Segment[];
    fieldPartitions: Set<number>[]; // each partition is a set of indices into segments
    dead: boolean;

    peer: Peer;
    lastSentSegmentIndices: Map<string, number>; // per player
    pendingReliableState: boolean;
    inputs: InputSequence;
}

type StepHeads = Map<Player, { index: number; segment: Segment }>;

interface PortalHit {
    point: Point;
    exitPoint: Point;
    exitDirection: Direction;
    pairIndex: number;
    side: 0 | 1;
}

interface IgnoredPortal {
    pairIndex: number;
    side: 0 | 1;
}

const settingLimits = {
    moveSpeed: { min: 0.1, max: 2.0 },
    lineWidth: { min: 0.001, max: 0.02 },
    maxPortals: { min: 0, max: 8 },
    aspectRatio: { min: 0.2, max: 5.0 }
} as const;

const defaultSettings: GameSettings = {
    aspectRatio: 1.5, fieldShape: "rectangle", lineWidth: 0.002, maxPortals: 1,
    moveSpeed: 0.3, obstacles: false, portals: false
};

const isNumberInRange = (value: number, limit: { readonly min: number; readonly max: number }) => {
    return typeof value === "number" && Number.isFinite(value) && value >= limit.min && value <= limit.max;
}

const isIntegerInRange = (value: number, limit: { readonly min: number; readonly max: number }) => {
    return Number.isInteger(value) && isNumberInRange(value, limit);
}

const colorFromHex = (hex: string): [number, number, number] => {
    const r = parseInt(hex.slice(1, 3), 16) / 255.0;
    const g = parseInt(hex.slice(3, 5), 16) / 255.0;
    const b = parseInt(hex.slice(5, 7), 16) / 255.0;
    return [ r, g, b ];
}

export class Game {
    private broadcast: (event: Event, data?: unknown) => void;
    private players: Map<string, Player>;

    private numPartitions: number = 10; // number of partitions per axis
    private subTickRate: number = 3;
    private tailInterval: number = 1; // send the volatile tail every N ticks (1 = 60Hz); raise to cut bandwidth (clients predict/interpolate the gaps)
    private lagCompEnabled: boolean = true; // apply turns at the client's stamped tick (cancels the prediction corner-snap)
    private settings = { ...defaultSettings };
    private settingsTick = 0;
    private fieldSegments: Segment[] = buildFieldSegments(this.settings.aspectRatio, this.settings.fieldShape);
    private worldSegments: Segment[] = [];
    private portalPairs: PortalPair[] = [];
    private portalCapSegments: Segment[] = [];
    private worldPartitions: Set<number>[];
    private minSpawnDistanceFromEdge: number = 0.1;
    private minSpawnDistanceFromObstacle: number = 0.12;

    private static readonly countdownDuration = 3000;

    private playing: boolean = false;
    private tick: number = 0; // free-running 60Hz counter; stamps volatile packets for ordering and as the shared time base
    private round = 0;
    private snapshotPage = 0;
    private lastTime: number | null = null;
    private accumulated = 0;
    private roundStartTime: number | null = null;
    private prevAlive: string[] = []; // list of ids of players that were alive last tick
    private nextPlayerIndex: number = 0;

    constructor(broadcast: (event: Event, data?: unknown) => void) {
        this.broadcast = broadcast;
        this.players = new Map<string, Player>();
        this.worldPartitions = this.createPartitionGrid();
    }

    advance(now: number) {
        if (this.lastTime !== null) this.accumulated += Math.min(Math.max(now - this.lastTime, 0), 250);
        this.lastTime = now;
        const step = 1000 / tickRate;
        while (this.accumulated + 1e-9 >= step) {
            this.accumulated -= step;
            this.gameLoop();
        }
    }

    getSettings(): GameSettings { return { ...this.settings }; }

    updateSettings(changes: Partial<GameSettings>) {
        const previous = this.settings;
        const { aspectRatio, fieldShape, lineWidth, maxPortals, moveSpeed, obstacles, portals } = { ...previous, ...changes };
        if (!isFieldShape(fieldShape) || typeof obstacles !== 'boolean' || typeof portals !== 'boolean' ||
            !isNumberInRange(aspectRatio, settingLimits.aspectRatio) ||
            !isNumberInRange(lineWidth, settingLimits.lineWidth) ||
            !isNumberInRange(moveSpeed, settingLimits.moveSpeed) ||
            !isIntegerInRange(maxPortals, settingLimits.maxPortals)) return;
        const fieldChanged = aspectRatio !== previous.aspectRatio || fieldShape !== previous.fieldShape;
        const gridChanged = aspectRatio !== previous.aspectRatio || lineWidth !== previous.lineWidth;
        const portalSettingsChanged = portals !== previous.portals || maxPortals !== previous.maxPortals;
        if (!fieldChanged && !gridChanged && !portalSettingsChanged && obstacles === previous.obstacles && moveSpeed === previous.moveSpeed) return;

        this.settings = { aspectRatio, fieldShape, lineWidth, maxPortals, moveSpeed, obstacles, portals };
        this.settingsTick = this.tick;
        if (fieldChanged) this.rebuildFieldSegments();
        if (gridChanged) {
            for (const player of this.players.values()) player.fieldPartitions = this.indexSegments(player.segments);
        }

        const inRound = this.playing || this.roundStartTime !== null;
        let walls = this.worldSegments;
        if (obstacles !== previous.obstacles) walls = obstacles && inRound ? this.buildRandomObstacles() : [];
        else if (fieldChanged && walls.length) walls = walls.filter(wall => isSegmentInField(wall, this.fieldSegments));
        const wallsChanged = walls !== this.worldSegments;
        if (wallsChanged || gridChanged) this.setWorldSegments(walls);

        let pairs = this.portalPairs;
        if ((fieldChanged || wallsChanged || lineWidth !== previous.lineWidth) && pairs.length) {
            pairs = pairs.filter(pair => pair.every(segment => this.isPortalSegmentClear(segment, [], 0)));
        }
        if (portalSettingsChanged) {
            pairs = portals ? pairs.slice(0, maxPortals) : [];
            if (portals && inRound && (!previous.portals || maxPortals > previous.maxPortals)) {
                pairs = this.buildRandomPortalPairs(pairs);
            }
        }
        const pairsChanged = pairs !== this.portalPairs;
        if (pairsChanged) this.setPortalPairs(pairs);
        this.broadcast("game_settings", this.settings);
        if (wallsChanged || pairsChanged) this.sendWorldState();
    }

    private segmentToPartitions(segment: Segment): number[] {
        const partitionSizeX = 2 * this.settings.aspectRatio / this.numPartitions;
        const partitionSizeY = 2.0 / this.numPartitions;
        const minX = Math.floor((Math.min(segment[0][0], segment[1][0]) - this.settings.lineWidth + this.settings.aspectRatio) / partitionSizeX);
        const maxX = Math.floor((Math.max(segment[0][0], segment[1][0]) + this.settings.lineWidth + this.settings.aspectRatio) / partitionSizeX);
        const minY = Math.floor((Math.min(segment[0][1], segment[1][1]) - this.settings.lineWidth + 1.0) / partitionSizeY);
        const maxY = Math.floor((Math.max(segment[0][1], segment[1][1]) + this.settings.lineWidth + 1.0) / partitionSizeY);
        const partitions = new Set<number>();
        const addPartition = (x: number, y: number) => {
            if (x >= 0 && x < this.numPartitions && y >= 0 && y < this.numPartitions) {
                partitions.add(y * this.numPartitions + x);
            }
        }

        for (let x = minX; x <= maxX; x++) {
            for (let y = minY; y <= maxY; y++) {
                addPartition(x, y);
            }
        }
        return [...partitions];
    }

    private createPartitionGrid() {
        const partitions = new Array<Set<number>>(this.numPartitions * this.numPartitions);
        for (let i = 0; i < partitions.length; i++) {
            partitions[i] = new Set<number>();
        }
        return partitions;
    }

    private addSegmentToPartitions(partitions: Set<number>[], segmentIndex: number, segment: Segment) {
        for (const partition of this.segmentToPartitions(segment)) {
            partitions[partition].add(segmentIndex);
        }
    }

    private rebuildFieldSegments() {
        this.fieldSegments = buildFieldSegments(this.settings.aspectRatio, this.settings.fieldShape);
    }

    private setWorldSegments(segments: Segment[]) {
        this.worldSegments = segments;
        this.worldPartitions = this.indexSegments(segments);
    }

    private setPortalPairs(pairs: PortalPair[]) {
        this.portalPairs = pairs;
        this.portalCapSegments = pairs.flatMap(pair => pair.flatMap(segment => getPortalCapSegments(segment, this.settings.lineWidth)));
    }

    private buildRoundWorld() {
        this.setWorldSegments(this.settings.obstacles ? this.buildRandomObstacles() : []);
        this.setPortalPairs(this.settings.portals ? this.buildRandomPortalPairs() : []);
    }

    private indexSegments(segments: Segment[]) {
        const partitions = this.createPartitionGrid();
        segments.forEach((segment, index) => this.addSegmentToPartitions(partitions, index, segment));
        return partitions;
    }

    private buildRandomObstacles(): Segment[] {
        const segments: Segment[] = [];
        const numSegments = 2 + Math.floor(Math.random() * 5);
        for (let i = 0; i < numSegments; i++) {
            const segment = this.buildRandomObstacle();
            if (segment) {
                segments.push(segment);
            }
        }
        return segments;
    }

    private buildRandomObstacle(): Segment | null {
        const fieldMargin = this.getFieldMargin();
        for (let i = 0; i < 64; i++) {
            const center = this.getRandomFieldPoint(fieldMargin);
            const angle = Math.random() * Math.PI * 2;
            const length = getFieldMinRadius(this.settings.aspectRatio) * (0.25 + Math.random() * 0.35);
            const dx = Math.cos(angle) * length / 2;
            const dy = Math.sin(angle) * length / 2;
            const segment: Segment = [[center[0] - dx, center[1] - dy], [center[0] + dx, center[1] + dy]];
            if (isSegmentInField(segment, this.fieldSegments, fieldMargin)) {
                return segment;
            }
        }
        return null;
    }

    private buildRandomPortalPairs(pairs: PortalPair[] = []): PortalPair[] {
        const existingSegments = pairs.flat();
        const pairCount = this.settings.maxPortals === 0 ? 0 : 1 + Math.floor(Math.random() * this.settings.maxPortals);
        for (let i = pairs.length; i < pairCount; i++) {
            const pair = this.buildRandomPortalPair(existingSegments);
            if (pair) {
                pairs.push(pair);
                existingSegments.push(...pair);
            }
        }
        return pairs;
    }

    private buildRandomPortalPair(existingSegments: Segment[]): PortalPair | null {
        const length = getFieldMinRadius(this.settings.aspectRatio) * (0.18 + Math.random() * 0.16);
        const first = this.buildRandomPortalSegment(existingSegments, length);
        if (!first) {
            return null;
        }

        const second = this.buildRandomPortalSegment([...existingSegments, first], length, first);
        return second ? [first, second] : null;
    }

    private buildRandomPortalSegment(existingSegments: Segment[], length: number, linkedSegment?: Segment): Segment | null {
        const fieldMargin = this.getFieldMargin();
        for (let i = 0; i < 64; i++) {
            const center = this.getRandomFieldPoint(fieldMargin);
            const horizontal = Math.random() < 0.5;
            const half = length / 2;
            let segment: Segment = horizontal
                ? [[center[0] - half, center[1]], [center[0] + half, center[1]]]
                : [[center[0], center[1] - half], [center[0], center[1] + half]];
            if (Math.random() < 0.5) {
                segment = [segment[1], segment[0]];
            }
            if (linkedSegment && this.segmentCenterDistanceSq(segment, linkedSegment) < this.getMinPortalPairDistanceSq()) {
                continue;
            }
            if (this.isPortalSegmentClear(segment, existingSegments, fieldMargin)) {
                return segment;
            }
        }
        return null;
    }

    private segmentCenterDistanceSq(a: Segment, b: Segment) {
        const dx = (a[0][0] + a[1][0] - b[0][0] - b[1][0]) / 2;
        const dy = (a[0][1] + a[1][1] - b[0][1] - b[1][1]) / 2;
        return dx * dx + dy * dy;
    }

    private getMinPortalPairDistanceSq() {
        const distance = getFieldMinRadius(this.settings.aspectRatio) * 0.6;
        return distance * distance;
    }

    private isPortalSegmentClear(segment: Segment, existingSegments: Segment[], fieldMargin: number) {
        const candidateSegments = [segment, ...getPortalCapSegments(segment, this.settings.lineWidth)];
        const blockingSegments = [
            ...this.worldSegments,
            ...existingSegments.flatMap(segment => [segment, ...getPortalCapSegments(segment, this.settings.lineWidth)])
        ];
        if (candidateSegments.some(segment => !isSegmentInField(segment, this.fieldSegments, fieldMargin))) {
            return false;
        }
        for (const candidate of candidateSegments) {
            for (const blocker of blockingSegments) {
                if (this.lineToLineCollision(candidate, blocker)) {
                    return false;
                }
            }
        }
        return true;
    }

    private getRandomFieldPoint(margin: number = 0): Point {
        let point: Point = [0, 0];
        for (let i = 0; i < 64; i++) {
            point = [
                Math.random() * 2 * this.settings.aspectRatio - this.settings.aspectRatio,
                Math.random() * 2 - 1
            ];
            if (isPointInField(point, this.fieldSegments, margin)) {
                return point;
            }
        }
        return [0, 0];
    }

    private getFieldMargin() {
        if (this.settings.fieldShape === "rectangle") {
            return this.minSpawnDistanceFromEdge;
        }
        return Math.min(this.minSpawnDistanceFromEdge, getFieldMinRadius(this.settings.aspectRatio) * 0.25);
    }

    private getSpawnPoint(): Point {
        let spawnPoint: Point = [0, 0];
        const fieldMargin = this.getFieldMargin();
        for (let i = 0; i < 32; i++) {
            spawnPoint = this.getRandomFieldPoint(fieldMargin);
            if (this.isSpawnPointClear(spawnPoint, fieldMargin)) {
                break;
            }
        }
        return spawnPoint;
    }

    private isSpawnPointClear(point: Point, fieldMargin: number) {
        if (!isPointInField(point, this.fieldSegments, fieldMargin)) {
            return false;
        }

        const minDistSq = this.minSpawnDistanceFromObstacle * this.minSpawnDistanceFromObstacle;
        for (const segment of this.worldSegments) {
            if (pointToSegmentDistanceSq(point, segment) < minDistSq) {
                return false;
            }
        }
        for (const [portalA, portalB] of this.portalPairs) {
            if (pointToSegmentDistanceSq(point, portalA) < minDistSq || pointToSegmentDistanceSq(point, portalB) < minDistSq) {
                return false;
            }
        }
        return true;
    }

    private getBoundaryCollision(oldEnd: Point, newEnd: Point): Point | null {
        const movement: Segment = [oldEnd, newEnd];
        let hit: Point | null = null;
        for (const boundary of this.fieldSegments) {
            const collision = this.lineToLineCollision(movement, boundary);
            if (collision) {
                hit = collision;
                movement[1] = collision;
            }
        }
        return hit ?? (isPointInField(newEnd, this.fieldSegments) ? null : oldEnd);
    }

    private lineToLineCollision(line1: Segment, line2: Segment): Point | null {
        return getLineCollision(line1, line2, this.settings.lineWidth);
    }

    private getPortalNormal(segment: Segment): Point {
        const dx = segment[1][0] - segment[0][0];
        const dy = segment[1][1] - segment[0][1];
        const length = Math.hypot(dx, dy);
        return [-dy / length, dx / length];
    }

    private directionFromVector(vector: Point): Direction {
        if (vector[0] > 0) return Direction.Right;
        if (vector[0] < 0) return Direction.Left;
        if (vector[1] > 0) return Direction.Up;
        return Direction.Down;
    }

    private pointOnSegment(segment: Segment, t: number): Point {
        return [
            segment[0][0] + (segment[1][0] - segment[0][0]) * t,
            segment[0][1] + (segment[1][1] - segment[0][1]) * t
        ];
    }

    private getSegmentT(segment: Segment, point: Point) {
        const dx = segment[1][0] - segment[0][0];
        const dy = segment[1][1] - segment[0][1];
        const lengthSq = dx * dx + dy * dy;
        return ((point[0] - segment[0][0]) * dx + (point[1] - segment[0][1]) * dy) / lengthSq;
    }

    private getPortalHit(direction: Direction, oldEnd: Point, newEnd: Point): PortalHit | null {
        const movement: Segment = [oldEnd, newEnd];
        const directionVector = directionToVector(direction);
        let closestHit: PortalHit | null = null;
        let closestDistSq = Infinity;

        for (let pairIndex = 0; pairIndex < this.portalPairs.length; pairIndex++) {
            const pair = this.portalPairs[pairIndex];
            for (const side of [0, 1] as const) {
                const entry = pair[side];
                const exit = pair[side === 0 ? 1 : 0];
                const normal = this.getPortalNormal(entry);
                const sideSign = directionVector[0] * normal[0] + directionVector[1] * normal[1];
                if (sideSign === 0) {
                    continue;
                }

                const point = this.lineToLineCollision(movement, entry);
                if (!point) {
                    continue;
                }

                const t = this.getSegmentT(entry, point);
                if (t < 0 || t > 1) {
                    continue;
                }

                const dx = point[0] - oldEnd[0];
                const dy = point[1] - oldEnd[1];
                const distSq = dx * dx + dy * dy;
                if (distSq >= closestDistSq || distSq <= 0) {
                    continue;
                }

                const exitNormal = this.getPortalNormal(exit);
                const exitVector: Point = [exitNormal[0] * Math.sign(sideSign), exitNormal[1] * Math.sign(sideSign)];
                closestDistSq = distSq;
                closestHit = {
                    point,
                    exitPoint: this.pointOnSegment(exit, t),
                    exitDirection: this.directionFromVector(exitVector),
                    pairIndex,
                    side
                };
            }
        }

        return closestHit;
    }

    private getClosestTrailCollision(
        player: Player,
        oldSegmentEnd: Point,
        newSegmentEnd: Point,
        partitions: number[],
        ignoredPortal?: IgnoredPortal,
        stepHeads?: StepHeads
    ): Point | null {
        const consideredSegment = [ oldSegmentEnd, newSegmentEnd ] as Segment;
        let closestCollision: Point | null = null;
        let closestDistSq = Infinity;
        const considerCollision = (collision: Point | null) => {
            if (!collision) {
                return;
            }

            const dx = collision[0] - oldSegmentEnd[0];
            const dy = collision[1] - oldSegmentEnd[1];
            const distSq = dx * dx + dy * dy;
            if (distSq < closestDistSq) {
                closestDistSq = distSq;
                closestCollision = collision;
            }
        }

        for (const partition of partitions) {
            for (const player2 of this.players.values()) {
                for (const segmentIndex of player2.fieldPartitions[partition]) {
                    if (player.id === player2.id && (player.segments.length - 1) - segmentIndex < 2) {
                        continue;
                    }

                    const before = player2 !== player ? stepHeads?.get(player2) : undefined;
                    if (before && segmentIndex > before.index) continue;
                    const trail = before && segmentIndex === before.index ? before.segment : player2.segments[segmentIndex];
                    considerCollision(this.lineToLineCollision(consideredSegment, trail));
                }
            }
            for (const segmentIndex of this.worldPartitions[partition]) {
                considerCollision(this.lineToLineCollision(consideredSegment, this.worldSegments[segmentIndex]));
            }
        }

        for (const cap of this.portalCapSegments) {
            considerCollision(this.lineToLineCollision(consideredSegment, cap));
        }

        for (let pairIndex = 0; pairIndex < this.portalPairs.length; pairIndex++) {
            const pair = this.portalPairs[pairIndex];
            for (const side of [0, 1] as const) {
                if (ignoredPortal?.pairIndex === pairIndex && ignoredPortal.side === side) {
                    continue;
                }
                considerCollision(this.lineToLineCollision(consideredSegment, pair[side]));
            }
        }

        return closestCollision;
    }

    startRound() {
        if (this.playing || this.roundStartTime !== null || this.players.size < 2) {
            return;
        }
        this.round++;
        this.buildRoundWorld();
        this.sendWorldState();

        for (const player of this.players.values()) {
            const startPoint = this.getSpawnPoint();

            player.direction = Math.floor(Math.random() * 4);
            const directionVector = directionToVector(player.direction);
            const endPoint: Point = [ startPoint[0] + directionVector[0] * this.settings.lineWidth, startPoint[1] + directionVector[1] * this.settings.lineWidth ];
            const segment = [ startPoint, endPoint ] as Segment;

            player.segments = [segment];
            player.fieldPartitions = this.createPartitionGrid();
            this.addSegmentToPartitions(player.fieldPartitions, 0, segment);

            player.dead = false;
            player.pendingReliableState = false;
            player.inputs = new InputSequence();

            for (const id of this.players.keys()) {
                player.lastSentSegmentIndices.set(id, 0);
            }
        }

        this.roundStartTime = this.tick + Game.countdownDuration * tickRate / 1000;
        this.broadcast("starting", { round: this.round, tick: this.tick, startsAt: this.roundStartTime });
        for (const receiver of this.players.values()) {
            this.sendGameState(receiver);
        }

        this.prevAlive = Array.from(this.players.keys());
        this.sendSnapshots();
    }

    addPlayer(peer: Peer, id: string, name: string, color: string) {
        if (!this.players.has(id)) {
            const colorVector = colorFromHex(color);
            const score = 0;
            if (this.nextPlayerIndex > uint16Max) {
                peer.close();
                return;
            }
            const index = this.nextPlayerIndex++;

            // introduce new player to existing players
            this.broadcast("modify_player", {
                id,
                index,
                name,
                color: colorVector,
                score
            } as PlayerInfo);

            const fieldPartitions = this.createPartitionGrid();

            this.players.set(id, {
                id,
                index,
                name,
                color: colorVector,
                score,

                startingDirection: null,
                direction: Direction.Up, // doesn't matter, will be overwritten
                segments: [],
                fieldPartitions,
                dead: true,

                peer,
                lastSentSegmentIndices: new Map<string, number>(),
                pendingReliableState: false,
                inputs: new InputSequence()
            });
        } else {
            const player = this.players.get(id)!;
            player.peer = peer;
            this.resetSentSegments(player);
        }

    }

    getSync(id: string): GameSync {
        const receiver = this.players.get(id)!;
        for (const player of this.players.values()) receiver.lastSentSegmentIndices.set(player.id, Math.max(0, player.segments.length - 1));
        return structuredClone({ round: this.round, tick: this.tick, ack: receiver.inputs.ack,
            playing: this.playing, startsAt: this.roundStartTime, settings: this.settings,
            self: receiver.index,
            world: this.worldSegments, portals: this.portalPairs,
            players: [...this.players.values()].map(p => ({ id: p.id, index: p.index, name: p.name,
                color: p.color, score: p.score, segments: p.segments, direction: p.direction, dead: p.dead })) });
    }

    removePlayer(id: string) {
        if (!this.players.has(id)) {
            return;
        }
        this.players.delete(id);
        for (const otherPlayer of this.players.values()) {
            otherPlayer.lastSentSegmentIndices.delete(id);
        }
        this.broadcast("remove", id);

        if (this.players.size === 0) {
            this.settings = { ...defaultSettings };
            this.playing = false;
            this.roundStartTime = null;
            this.prevAlive = [];
            this.rebuildFieldSegments();
            this.setWorldSegments([]);
            this.setPortalPairs([]);
            this.nextPlayerIndex = 0;
        }
    }

    getTick() {
        return this.tick;
    }

    resetInputs(id: string) {
        const player = this.players.get(id)!;
        const ack = player.inputs.ack;
        player.inputs = new InputSequence();
        player.inputs.ack = ack;
    }

    processInputs(id: string, batch: any) {
        const player = this.players.get(id);
        if (!player || !batch || batch.round !== this.round) return;
        for (const turn of player.inputs.receive(batch.turns)) this.processInput(id, turn.d, turn.t);
    }

    private processInput(id: string, direction: Direction, clientTick: number) {
        if (!this.players.has(id)) {
            return;
        }

        const player = this.players.get(id)!;
        if (player.dead) return;
        if (!this.playing) {
            if (this.roundStartTime !== null) player.startingDirection = direction;
            return;
        }

        if (this.turnWithLagComp(player, direction, clientTick)) {
            for (const receiver of this.players.values()) {
                this.sendGameState(receiver, [player]);
            }
        }
    }

    // Applies a turn at the tick the client perceived, rather than at arrival: rewinds the head back
    // along the current segment to where it was at clientTick, turns there, then replays the rewound
    // distance in the new direction (re-checking collisions). The turn point then matches the client's
    // prediction, cancelling the corner-snap. Rewind is bounded by the segment length and maxRewindTicks.
    private turnWithLagComp(player: Player, direction: Direction, clientTick: number): boolean {
        const rewindTicks = this.lagCompEnabled && clientTick > 0
            ? Math.min(Math.max(this.tick - clientTick, 0), this.tick - this.settingsTick, maxPredictionTicks)
            : 0;
        if (rewindTicks <= 0) {
            return this.addSegment(player, direction);
        }

        // Mirror addSegment's guards before mutating anything (a turn must change axis).
        if (player.dead || player.segments.length >= uint16Max) {
            return false;
        }
        const lastDirection = directionToVector(player.direction);
        if (!canTurn(player.direction, direction)) return false;

        const last = player.segments[player.segments.length - 1];
        const start = last[0];
        const head = last[1];
        const maxRewind = Math.hypot(head[0] - start[0], head[1] - start[1]);
        const rewoundDistance = Math.min(this.settings.moveSpeed * rewindTicks / tickRate, maxRewind);

        head[0] -= lastDirection[0] * rewoundDistance;
        head[1] -= lastDirection[1] * rewoundDistance;

        this.addSegment(player, direction);
        this.movePlayer(player, rewoundDistance);
        return true;
    }

    private resetSentSegments(player: Player) {
        for (const playerId of this.players.keys()) {
            player.lastSentSegmentIndices.set(playerId, 0);
        }
    }

    private addSegment(player: Player, direction: Direction): boolean {
        if (player.dead) {
            return false;
        }
        if (player.segments.length >= uint16Max) {
            return false;
        }

        if (!canTurn(player.direction, direction)) return false;
        player.pendingReliableState = true;
        const lastEnd = player.segments[player.segments.length - 1][1];
        const newPoint = turnStart(lastEnd, player.direction, direction, this.settings.lineWidth);
        player.direction = direction;
        player.segments.push([ newPoint, [newPoint[0], newPoint[1]] ] as Segment);
        return true;
    }

    private movePlayer(player: Player, distance: number, stepHeads?: StepHeads, portalDepth = 0) {
        if (player.dead || distance <= 0) {
            return;
        }

        const lastSegment = player.segments[player.segments.length - 1];
        const direction = directionToVector(player.direction);
        const oldSegmentEnd: Point = [lastSegment[1][0], lastSegment[1][1]];
        lastSegment[1][0] += direction[0] * distance;
        lastSegment[1][1] += direction[1] * distance;

        const portalHit = portalDepth < 4 ? this.getPortalHit(player.direction, oldSegmentEnd, lastSegment[1]) : null;
        if (portalHit) {
            lastSegment[1] = portalHit.point;
        }

        const boundaryCollision = this.getBoundaryCollision(oldSegmentEnd, lastSegment[1]);
        if (boundaryCollision) lastSegment[1] = boundaryCollision;

        const newPartitions = this.segmentToPartitions([ oldSegmentEnd, lastSegment[1] ]);
        for (const partition of newPartitions) {
            player.fieldPartitions[partition].add(player.segments.length - 1);
        }

        const ignoredPortal = portalHit ? { pairIndex: portalHit.pairIndex, side: portalHit.side } : undefined;
        const closestCollision = this.getClosestTrailCollision(player, oldSegmentEnd, lastSegment[1], newPartitions, ignoredPortal, stepHeads);
        const stop = closestCollision ?? boundaryCollision;
        if (stop) {
            player.dead = true;
            player.pendingReliableState = true;
            lastSegment[1] = stop;
            return;
        }

        if (portalHit) {
            this.exitPortal(player, portalHit);
            const dx = portalHit.point[0] - oldSegmentEnd[0];
            const dy = portalHit.point[1] - oldSegmentEnd[1];
            const remainingDistance = distance - Math.hypot(dx, dy);
            this.movePlayer(player, remainingDistance, stepHeads, portalDepth + 1);
        }
    }

    private exitPortal(player: Player, portalHit: PortalHit) {
        if (player.segments.length >= uint16Max) {
            player.dead = true;
            return;
        }

        const directionVector = directionToVector(portalHit.exitDirection);
        const startPoint: Point = [
            portalHit.exitPoint[0] + directionVector[0] * this.settings.lineWidth * 2,
            portalHit.exitPoint[1] + directionVector[1] * this.settings.lineWidth * 2
        ];
        player.direction = portalHit.exitDirection;
        player.segments.push([startPoint, [startPoint[0], startPoint[1]]] as Segment);
        player.pendingReliableState = true;
    }

    private trailExtent(players: { segments: Segment[] }[]) {
        const aspect = this.settings.aspectRatio;
        const outside = players.some(player => player.segments.some(([a, b]) => Math.abs(a[0]) > aspect || Math.abs(b[0]) > aspect));
        return outside ? settingLimits.aspectRatio.max : aspect;
    }

    private writeSegment(view: DataView, offset: number, segment: Segment, extent = this.settings.aspectRatio) {
        view.setUint16(offset + worldStatePacket.segmentStartXOffset, coordToUint16(segment[0][0], -extent, extent), true);
        view.setUint16(offset + worldStatePacket.segmentStartYOffset, coordToUint16(segment[0][1], -1.0, 1.0), true);
        view.setUint16(offset + worldStatePacket.segmentEndXOffset, coordToUint16(segment[1][0], -extent, extent), true);
        view.setUint16(offset + worldStatePacket.segmentEndYOffset, coordToUint16(segment[1][1], -1.0, 1.0), true);
    }

    private sendGameState(receiver: Player, sources?: Iterable<Player>) {
        const playerData: { index: number; startIndex: number; segments: Segment[] }[] = [];
        let totalSegments = 0;

        for (const source of (sources ?? this.players.values())) {
            const lastSentIndex = receiver.lastSentSegmentIndices.get(source.id) ?? 0;
            const segments = source.segments.slice(lastSentIndex);
            if (segments.length > 0) {
                playerData.push({ index: source.index, startIndex: lastSentIndex, segments });
                totalSegments += segments.length;
                receiver.lastSentSegmentIndices.set(source.id, source.segments.length - 1);
            }
        }

        if (playerData.length === 0) return;

        const headerSize = gameStatePacket.headerBytes + playerData.length * gameStatePacket.playerHeaderBytes;
        const extent = this.trailExtent(playerData);
        const segmentEnd = headerSize + totalSegments * gameStatePacket.segmentBytes;
        const buffer = new ArrayBuffer(segmentEnd + (extent === this.settings.aspectRatio ? 0 : Float32Array.BYTES_PER_ELEMENT));
        const view = new DataView(buffer);

        if (segmentEnd < buffer.byteLength) view.setFloat32(segmentEnd, extent, true);
        view.setUint32(gameStatePacket.roundOffset, this.round, true);
        view.setUint32(gameStatePacket.tickOffset, this.tick, true);
        view.setUint8(gameStatePacket.playerCountOffset, playerData.length);

        let offset = gameStatePacket.headerBytes;
        let segmentOffset = headerSize;

        for (const { index, startIndex, segments } of playerData) {
            view.setUint16(offset + gameStatePacket.playerIndexOffset, index, true);
            view.setUint16(offset + gameStatePacket.playerStartIndexOffset, startIndex, true);
            view.setUint16(offset + gameStatePacket.playerSegmentCountOffset, segments.length, true);
            offset += gameStatePacket.playerHeaderBytes;

            for (const segment of segments) {
                this.writeSegment(view, segmentOffset, segment, extent);
                segmentOffset += gameStatePacket.segmentBytes;
            }
        }

        receiver.peer.send("game_state", buffer);
    }

    private sendWorldState() {
        const portalPairCountOffset = worldStatePacket.segmentCountBytes + this.worldSegments.length * worldStatePacket.segmentBytes;
        const buffer = new ArrayBuffer(
            portalPairCountOffset +
            worldStatePacket.portalPairCountBytes +
            this.portalPairs.length * worldStatePacket.portalPairBytes
        );
        const view = new DataView(buffer);
        view.setUint16(worldStatePacket.segmentCountOffset, this.worldSegments.length, true);

        let offset = worldStatePacket.segmentCountBytes;
        for (const segment of this.worldSegments) {
            this.writeSegment(view, offset, segment);
            offset += worldStatePacket.segmentBytes;
        }
        view.setUint8(offset, this.portalPairs.length);
        offset += worldStatePacket.portalPairCountBytes;

        for (const [portalA, portalB] of this.portalPairs) {
            this.writeSegment(view, offset + worldStatePacket.portalSegmentAOffset, portalA);
            this.writeSegment(view, offset + worldStatePacket.portalSegmentBOffset, portalB);
            offset += worldStatePacket.portalPairBytes;
        }

        this.broadcast("world_state", buffer);
    }

    sendSnapshots() {
        const players: HeadState[] = [...this.players.values()].filter(p => p.segments.length > 0).map(p => ({
            index: p.index, segmentIndex: p.segments.length - 1, direction: p.direction, dead: p.dead,
            segments: p.segments.slice(-snapshotHistory)
        }));
        // 30 heads with three recent segments fit below 1 KB, including framing.
        const start = this.snapshotPage++ % Math.max(1, Math.ceil(players.length / 30)) * 30;
        const page = players.slice(start, start + 30);
        const extent = this.trailExtent(page);
        for (const receiver of this.players.values()) {
            receiver.peer.send('game_tail', encodeSnapshot({ round: this.round, tick: this.tick,
                ack: receiver.inputs.ack, playing: this.playing, players: page }, extent), true);
        }
    }

    private processSubTick() {
        const heads: StepHeads = new Map();
        for (const player of this.players.values()) {
            if (player.dead) continue;
            const index = player.segments.length - 1;
            const [start, end] = player.segments[index];
            heads.set(player, { index, segment: [start, [...end]] });
        }
        if (heads.size <= 1) return [...heads.keys()].map(player => player.id);
        const sweeps: { player: Player; path: Segment }[] = [];
        for (const [player, before] of heads) {
            this.movePlayer(player, this.settings.moveSpeed / (tickRate * this.subTickRate), heads);
            for (let i = before.index; i < player.segments.length; i++) {
                const [start, end] = player.segments[i];
                sweeps.push({ player, path: [i === before.index ? before.segment[1] : start, end] });
            }
        }
        for (let i = 0; i < sweeps.length; i++) {
            const a = sweeps[i];
            for (let j = i + 1; j < sweeps.length; j++) {
                const b = sweeps[j];
                if (a.player === b.player) continue;
                if (this.lineToLineCollision(a.path, b.path) || this.lineToLineCollision(b.path, a.path)) {
                    a.player.dead = b.player.dead = true;
                    a.player.pendingReliableState = b.player.pendingReliableState = true;
                }
            }
        }
        return [...heads.keys()].filter(player => !player.dead).map(player => player.id);
    }

    private beginPlaying() {
        for (const player of this.players.values()) {
            if (!player.dead && player.startingDirection !== null) {
                player.direction = player.startingDirection;
                const directionVector = directionToVector(player.direction);
                const startPoint = player.segments[0][0];
                const endPoint: Point = [ startPoint[0] + directionVector[0] * this.settings.lineWidth, startPoint[1] + directionVector[1] * this.settings.lineWidth ];
                player.segments = [[ startPoint, endPoint ] as Segment];
                this.addSegmentToPartitions(player.fieldPartitions, 0, player.segments[0]);
                this.resetSentSegments(player);
            }
        }
        this.roundStartTime = null;
        this.playing = true;
    }

    private sendDeathEvents(alive: string[]) {
        const aliveIds = new Set(alive);
        for (const id of this.prevAlive) {
            if (!aliveIds.has(id) && this.players.has(id)) {
                this.broadcast("death", id);
            }
        }
    }

    private gameLoop() {
        this.tick++;

        if (this.roundStartTime !== null && this.tick >= this.roundStartTime) {
            this.beginPlaying();
        }

        if (!this.playing) {
            if (this.tick % 6 === 0) this.sendSnapshots();
            return;
        }

        for (let i = 0; i < this.subTickRate; i++) {
            const alive = this.processSubTick();
            this.sendDeathEvents(alive);
            if (alive.length <= 1) {
                this.playing = false;

                const winners = (alive.length === 1 ? alive : this.prevAlive).filter(id => this.players.has(id));
                if (winners.length > 0) {
                    this.broadcast("round_over");
                }
                for (const id of winners) {
                    const player = this.players.get(id)!;
                    player.score++;
                    this.broadcast("modify_player", {
                        id,
                        index: player.index,
                        name: player.name,
                        color: player.color,
                        score: player.score
                    } as PlayerInfo);
                }
                for (const player of this.players.values()) {
                    player.startingDirection = null;
                    player.pendingReliableState = false;
                    this.sendGameState(player);
                }
                this.prevAlive = alive;
                this.sendSnapshots();
                return;
            }
            this.prevAlive = alive;
        }

        const reliableSources = Array.from(this.players.values()).filter(player => player.pendingReliableState);
        for (const receiver of this.players.values()) {
            receiver.startingDirection = null;
            if (reliableSources.length > 0) {
                this.sendGameState(receiver, reliableSources);
            }
        }
        if (reliableSources.length > 0 || this.tick % this.tailInterval === 0) {
            this.sendSnapshots();
        }
        for (const player of reliableSources) {
            player.pendingReliableState = false;
        }
    }
}
