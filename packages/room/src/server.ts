import { dset } from "dset";
import z from "zod";
import {
  createStatesSnapshot,
  getByPath,
  load,
  syncClass,
  DELETE_TOKEN,
  generateShortUUID,
  createStatesSnapshotDeep,
  compressMessage,
  createMessageCompressor,
  COMPRESSION_QUERY_PARAM,
  COMPRESSION_QUERY_VALUE,
  COMPRESSION_STREAM_QUERY_PARAM,
  COMPRESSION_STREAM_QUERY_VALUE,
  PathTable,
  PATH_FORMAT_QUERY_PARAM,
  PATH_FORMAT_QUERY_VALUE,
} from "@signe/sync";
import type { MessageCompressor, PathTableCursor } from "@signe/sync";
import type * as Party from "./types/party";
import {
  awaitReturn,
  buildObject,
  extractParams,
  isClass,
  batch,
  debounce,
  validationErrorDetails,
} from "./utils";
import { ServerResponse } from "./request/response";
import { createCorsInterceptor } from "./request/cors";
import { Signal, WritableSignal } from "@signe/reactive";

/**
 * The regular expression of a `@Request` path: `:name` segments match one segment, the rest matches as written.
 * It matches the whole request path (a trailing slash allowed): `/increment` does not match `/increment-v4`, and
 * `/users/:id` does not match `/users/1/extra`.
 */
function handlerPathRegex(handlerPath: string): RegExp {
  const pattern = handlerPath
    .split('/')
    .map((segment) => segment.startsWith(':')
      ? '([^/]+)'
      : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\/');
  return new RegExp(`^${pattern}\\/?$`);
}

const Message = z.object({
  action: z.string(),
  // Optional: an action can be sent without value, and Zod 4 requires the key of `z.any()`
  value: z.any().optional(),
});

type CreateRoomOptions = {
  getMemoryAll?: boolean;
  sessionExpiryTime?: number;
  throttleSync?: number;
  throttleStorage?: number;
};

export type StorageRestoreContext<TSnapshot = any> = {
  snapshot: TSnapshot;
  room: Party.Room;
  server: Server;
  legacy: boolean;
};

export type UserStorageRestoreContext<TUser = any, TSnapshot = any> = {
  userSnapshot: TSnapshot;
  user: TUser | undefined;
  publicId: string;
  usersPropName: string;
  room: Party.Room;
  server: Server;
  legacy: boolean;
};

type SessionData = {
  publicId: string;
  state?: any;
  created?: number;
  connected?: boolean;
  disconnectedAt?: number;
};

type TransferData = {
  privateId: string;
  publicId: string;
  restored: boolean;
  created: number;
  userSnapshot?: any;
};

type StorageMetrics = {
  loadMs: number;
  loadStateKeys: number;
  loadLegacyKeys: number;
  stateCompactions: number;
  stateCompactionDeletes: number;
  persistFlushes: number;
  persistWrites: number;
  persistDeletes: number;
  persistLastFlushMs: number;
  sessionGcRuns: number;
  sessionGcScanned: number;
  sessionGcExpired: number;
  sessionIndexRepairs: number;
  transferGcRuns: number;
  transferGcScanned: number;
  transferGcExpired: number;
};

const STATE_PREFIX = "state:";
const SESSION_PREFIX = "session:";
const SESSION_PUBLIC_PREFIX = "session-public:";
const TRANSFER_PREFIX = "transfer:";
const INTERNAL_PREFIX = "$room:";
const SESSION_GC_LAST_RUN_KEY = `${INTERNAL_PREFIX}session-gc:last-run`;
const TRANSFER_GC_LAST_RUN_KEY = `${INTERNAL_PREFIX}transfer-gc:last-run`;
const DEFAULT_TRANSFER_EXPIRY_MS = 5 * 60 * 1000;

/**
 * Serialized pieces of a sync packet, shared by all the clients of one broadcast.
 * `SyncFragments` writes JSON objects, `PathSyncFragments` the path table format.
 */
interface SyncPacketWriter {
  field(key: string, value: any): string;
  entity(collection: string, id: string, value: any, kind: "patch" | "full"): string;
  deleted(collection: string, id: string): string;
  /** A collection with its entity fragments. */
  collection(key: string, entries: string[]): string;
  /** Fields added for one client (`syncPacketHeader`). */
  header(header: Record<string, any>): string[];
  /** The whole packet of one client. */
  packet(conn: Party.Connection, parts: string[], obj: any): string;
}

class SyncFragments implements SyncPacketWriter {
  private fields = new Map<string, string>();
  private patches = new Map<string, string>();
  private fulls = new Map<string, string>();

  field(key: string, value: any): string {
    let fragment = this.fields.get(key);
    if (fragment === undefined) {
      fragment = `${JSON.stringify(key)}:${JSON.stringify(value)}`;
      this.fields.set(key, fragment);
    }
    return fragment;
  }

  entity(collection: string, id: string, value: any, kind: "patch" | "full"): string {
    const cache = kind === "patch" ? this.patches : this.fulls;
    const cacheKey = collection + "\u0000" + id;
    let fragment = cache.get(cacheKey);
    if (fragment === undefined) {
      fragment = `${JSON.stringify(id)}:${JSON.stringify(value)}`;
      cache.set(cacheKey, fragment);
    }
    return fragment;
  }

  deleted(_collection: string, id: string): string {
    return `${JSON.stringify(id)}:${JSON.stringify(DELETE_TOKEN)}`;
  }

  collection(key: string, entries: string[]): string {
    return `${JSON.stringify(key)}:{${entries.join(",")}}`;
  }

  header(header: Record<string, any>): string[] {
    const parts: string[] = [];
    for (const key in header) {
      parts.push(`${JSON.stringify(key)}:${JSON.stringify(header[key])}`);
    }
    return parts;
  }

  packet(_conn: Party.Connection, parts: string[], obj: any): string {
    return `{"type":"sync","value":{${parts.join(",")}}` + otherPacketKeys(obj) + "}";
  }
}

/** Keys of a packet other than `type` and `value` (for example `events`), as JSON fields. */
function otherPacketKeys(obj: any): string {
  let data = "";
  for (const key in obj) {
    if (key === "type" || key === "value") continue;
    data += `,${JSON.stringify(key)}:${JSON.stringify(obj[key])}`;
  }
  return data;
}

/** Path table pieces of a sync packet (see `PathTable` in `@signe/sync`). */
class PathSyncFragments implements SyncPacketWriter {
  private fields = new Map<string, string>();
  private patches = new Map<string, string>();
  private fulls = new Map<string, string>();

  constructor(private table: PathTable, private cursor: (conn: Party.Connection) => PathTableCursor) {
    table.startPacket();
  }

  field(key: string, value: any): string {
    let fragment = this.fields.get(key);
    if (fragment === undefined) {
      fragment = this.table.encode({ [key]: value });
      this.fields.set(key, fragment);
    }
    return fragment;
  }

  entity(collection: string, id: string, value: any, kind: "patch" | "full"): string {
    const cache = kind === "patch" ? this.patches : this.fulls;
    const cacheKey = collection + "\u0000" + id;
    let fragment = cache.get(cacheKey);
    if (fragment === undefined) {
      fragment = value !== null && typeof value === "object" && !Array.isArray(value)
        ? this.table.encode(value, collection + "." + id)
        : this.table.encodeLeaf(collection + "." + id, value);
      cache.set(cacheKey, fragment);
    }
    return fragment;
  }

  deleted(collection: string, id: string): string {
    return this.table.encodeLeaf(collection + "." + id, DELETE_TOKEN);
  }

  collection(_key: string, entries: string[]): string {
    return joinPairs(entries);
  }

  header(header: Record<string, any>): string[] {
    return [this.table.encode(header)];
  }

  packet(conn: Party.Connection, parts: string[], obj: any): string {
    // The header comes last: the definitions must include the paths of this packet
    const pairs = joinPairs(parts);
    return `{"type":"sync",${this.table.header(this.cursor(conn))}"p":[${pairs}]` + otherPacketKeys(obj) + "}";
  }
}

/** Joins lists of pairs, skipping empty ones. */
function joinPairs(parts: string[]): string {
  let out = "";
  for (const part of parts) {
    if (part === "") continue;
    out += out === "" ? part : "," + part;
  }
  return out;
}

/**
 * Converts queued volatile events to a packet object and empties the queue.
 * Returns undefined when there is nothing to send.
 */
function takeEvents(queue: Map<string, any[]>): Record<string, any[]> | undefined {
  if (queue.size === 0) return undefined;
  const events = Object.fromEntries(queue);
  queue.clear();
  return events;
}

/**
 * @class Server
 * @implements {Party.Server}
 * @description Represents a server that manages rooms and connections for a multiplayer game or application.
 * 
 * @example
 * ```typescript
 * import { Room, Server, ServerIo } from "@yourpackage/room";
 * 
 * @Room({ path: "game" })
 * class GameRoom {
 *   // Room implementation
 * }
 * 
 * class MyServer extends Server {
 *   rooms = [GameRoom];
 * }
 * 
 * const server = new MyServer(new ServerIo("game"));
 * server.onStart();
 * ```
 */
export class Server implements Party.Server {
  subRoom = null;
  rooms: any[] = [];

  /**
   * @constructor
   * @param {Party.Room} room - The room object representing the current game or application instance.
   * 
   * @example
   * ```typescript
   * const server = new MyServer(new ServerIo("game"));
   * ```
   */
  constructor(readonly room: Party.Room) { }

  /**
    * @readonly
    * @property {boolean} isHibernate - Indicates whether the server is in hibernate mode.
    * 
    * @example
    * ```typescript
    * if (!server.isHibernate) {
    *   console.log("Server is active");
    * }
    * ```
    */
  get isHibernate(): boolean {
    return !!this["options"]?.hibernate;
  }

  get roomStorage(): Party.Storage {
    return this.room.storage
  }

  private stateKey(path: string) {
    return `${STATE_PREFIX}${path}`;
  }

  private sessionKey(privateId: string) {
    return `${SESSION_PREFIX}${privateId}`;
  }

  private sessionPublicKey(publicId: string) {
    return `${SESSION_PUBLIC_PREFIX}${publicId}`;
  }

  private transferKey(token: string) {
    return `${TRANSFER_PREFIX}${token}`;
  }

  private isInternalStorageKey(key: string) {
    return key.startsWith(STATE_PREFIX)
      || key.startsWith(SESSION_PREFIX)
      || key.startsWith(SESSION_PUBLIC_PREFIX)
      || key.startsWith(TRANSFER_PREFIX)
      || key.startsWith(INTERNAL_PREFIX);
  }

  private async listStorage<T = unknown>(prefix?: string) {
    if (!prefix) {
      return this.room.storage.list<T>();
    }
    return this.room.storage.list<T>({ prefix });
  }

  private async loadStatePath<T = unknown>(path: string) {
    return this.room.storage.get<T>(this.stateKey(path));
  }

  private async saveStatePath(path: string, value: any) {
    await this.room.storage.put(this.stateKey(path), value);
  }

  private async putStorageEntries(entries: Record<string, any>) {
    const keys = Object.keys(entries);
    if (keys.length === 0) return;
    if (keys.length === 1) {
      const key = keys[0];
      await this.room.storage.put(key, entries[key]);
      return;
    }
    await this.room.storage.put(entries);
  }

  private async deleteStorageKeys(keys: string[]) {
    const uniqueKeys = Array.from(new Set(keys));
    if (uniqueKeys.length === 0) return;
    if (uniqueKeys.length === 1) {
      await this.room.storage.delete(uniqueKeys[0]);
      return;
    }
    await this.room.storage.delete(uniqueKeys);
  }

  private async deleteStatePath(path: string) {
    const stateKey = this.stateKey(path);
    const descendantEntries = await this.listStorage(`${stateKey}.`);
    await this.deleteStorageKeys([
      ...Array.from(descendantEntries.keys()),
      stateKey,
    ]);
    await this.saveStatePath(path, DELETE_TOKEN);
  }

  private containsDeleteToken(value: any): boolean {
    if (value === DELETE_TOKEN) {
      return true;
    }
    if (!value || typeof value !== "object") {
      return false;
    }
    if (Array.isArray(value)) {
      return value.some((item) => this.containsDeleteToken(item));
    }
    return Object.values(value).some((item) => this.containsDeleteToken(item));
  }

  private async compactStateStorage(instance: any) {
    const entries = await this.listStorage(STATE_PREFIX);
    const keys = Array.from(entries.keys());
    if (keys.length === 0) {
      return;
    }

    const snapshot = createStatesSnapshotDeep(instance);
    await this.deleteStorageKeys(keys);
    await this.saveStatePath(".", snapshot);

    const metrics = instance.$storageMetrics as StorageMetrics | undefined;
    if (metrics) {
      metrics.stateCompactions += 1;
      metrics.stateCompactionDeletes += keys.length;
    }
  }

  private createUserFromClassType(classType: any, ...args: any[]) {
    if (!classType) {
      return undefined;
    }
    return isClass(classType) ? new classType() : classType(...args);
  }

  private async restoreUsersStorageSnapshot(
    instance: any,
    snapshot: any,
    options: { legacy: boolean }
  ) {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      return snapshot;
    }

    const restoreUser = instance["onUserStorageRestore"];
    if (typeof restoreUser !== "function") {
      return snapshot;
    }

    const signal = this.getUsersProperty(instance);
    const usersPropName = this.getUsersPropName(instance);
    if (!signal || !usersPropName) {
      return snapshot;
    }

    const usersSnapshot = snapshot[usersPropName];
    if (!usersSnapshot || typeof usersSnapshot !== "object" || Array.isArray(usersSnapshot)) {
      return snapshot;
    }

    const { classType } = signal.options || {};
    let nextSnapshot = snapshot;
    let nextUsersSnapshot = usersSnapshot;

    for (const [publicId, userSnapshot] of Object.entries(usersSnapshot)) {
      const user = this.createUserFromClassType(classType, publicId);
      const restoredUserSnapshot = await awaitReturn(
        restoreUser.call(instance, {
          userSnapshot,
          user,
          publicId,
          usersPropName,
          room: this.room,
          server: this,
          legacy: options.legacy,
        } satisfies UserStorageRestoreContext)
      );

      if (restoredUserSnapshot !== undefined && restoredUserSnapshot !== userSnapshot) {
        if (nextSnapshot === snapshot) {
          nextSnapshot = { ...snapshot };
        }
        if (nextUsersSnapshot === usersSnapshot) {
          nextUsersSnapshot = { ...usersSnapshot };
          nextSnapshot[usersPropName] = nextUsersSnapshot;
        }
        nextUsersSnapshot[publicId] = restoredUserSnapshot;
      }
    }

    return nextSnapshot;
  }

  private async restoreStorageSnapshot(
    instance: any,
    snapshot: any,
    options: { legacy: boolean }
  ) {
    const restoreSnapshot = instance["onStorageRestore"];
    let restoredSnapshot = snapshot;

    if (typeof restoreSnapshot === "function") {
      const result = await awaitReturn(
        restoreSnapshot.call(instance, {
          snapshot,
          room: this.room,
          server: this,
          legacy: options.legacy,
        } satisfies StorageRestoreContext)
      );
      if (result !== undefined) {
        restoredSnapshot = result;
      }
    }

    return this.restoreUsersStorageSnapshot(instance, restoredSnapshot, options);
  }

  private createStorageMetrics(): StorageMetrics {
    return {
      loadMs: 0,
      loadStateKeys: 0,
      loadLegacyKeys: 0,
      stateCompactions: 0,
      stateCompactionDeletes: 0,
      persistFlushes: 0,
      persistWrites: 0,
      persistDeletes: 0,
      persistLastFlushMs: 0,
      sessionGcRuns: 0,
      sessionGcScanned: 0,
      sessionGcExpired: 0,
      sessionIndexRepairs: 0,
      transferGcRuns: 0,
      transferGcScanned: 0,
      transferGcExpired: 0,
    };
  }

  private getTransferExpiryTime(subRoom: any) {
    return subRoom?.transferExpiryTime
      ?? subRoom?.constructor?.prototype?.transferExpiryTime
      ?? subRoom?.constructor?.transferExpiryTime
      ?? DEFAULT_TRANSFER_EXPIRY_MS;
  }

  private getPrivateId(conn: Party.Connection) {
    return (conn.state as any)?.privateId || conn.sessionId || conn.id;
  }

  private hasActiveSessionConnection(privateId: string) {
    return Array.from(this.room.getConnections())
      .some((conn) => this.getPrivateId(conn) === privateId);
  }

  /**
   * Whether `data` should be sent compressed to `conn`: the room enables compression,
   * the client asked for it, the message is large enough, and (for packets returned by
   * `interceptorPacket`) per-client compression is enabled.
   */
  private shouldCompress(conn: Party.Connection, subRoom: any, data: string, intercepted: boolean): boolean {
    const compression = subRoom?.$compression;
    if (!compression || !(conn.state as any)?.compression) return false;
    if (intercepted && !compression.intercepted) return false;
    return data.length >= compression.threshold;
  }

  async send(conn: Party.Connection, obj: any, subRoom: any) {
    if (this.usesSyncVisibility(obj, subRoom)) {
      this.sendPerClient(conn, this.buildVisibleSyncPacket(conn, obj, subRoom, this.syncWriter(conn, subRoom, {})), subRoom);
      return;
    }
    const intercepted = !!subRoom?.interceptorPacket;
    if (subRoom?.interceptorPacket) {
      // The interceptor may modify the packet: give it its own copy, unless the room says it does not
      if (subRoom.copyPacketForInterceptor !== false) {
        obj = structuredClone(obj);
      }
      const signal = this.getUsersProperty(subRoom);
      const { publicId } = conn.state as any;
      const user = signal?.()[publicId];
      obj = await awaitReturn(subRoom["interceptorPacket"]?.(user, obj, conn));
      if (obj === null) return;
    }
    let data: string;
    if (this.usesPathFormat(conn, obj)) {
      const table = this.pathTable(subRoom);
      table.startPacket();
      const body = this.pathPacketBody(obj, table.encode(obj.value));
      data = this.pathPacket(conn, table, body);
    } else {
      data = JSON.stringify(obj);
    }
    conn.send(
      this.shouldCompress(conn, subRoom, data, intercepted)
        ? this.compressForClient(conn, subRoom, data)
        : data
    );
  }

  /** Compressors of the connections that read stream messages (see `createMessageCompressor`). */
  private compressors = new WeakMap<Party.Connection, MessageCompressor>();

  /**
   * Compresses a message built for this client only: with the connection's stream when the
   * client reads stream messages (3 times cheaper and 2 times smaller on small packets,
   * since the stream is set up once and messages refer to the previous ones), otherwise alone.
   */
  private compressForClient(conn: Party.Connection, subRoom: any, data: string): Uint8Array {
    const compression = subRoom.$compression;
    if (compression.stream === false || !(conn.state as any)?.compressionStream) {
      return compressMessage(data, compression.level);
    }
    let compressor = this.compressors.get(conn);
    if (!compressor) {
      compressor = createMessageCompressor({
        level: compression.level,
        windowBits: compression.windowBits,
        memLevel: compression.memLevel,
      });
      this.compressors.set(conn, compressor);
    }
    return compressor.compress(data);
  }

  /**
   * Sends a packet to every connection (except `exclude`).
   * Without `interceptorPacket`, the packet is serialized once and the same string is sent to all.
   */
  broadcast(obj: any, subRoom: any, exclude?: Set<Party.Connection>) {
    if (this.usesSyncVisibility(obj, subRoom)) {
      // Each entity is serialized once per broadcast (per format), then assembled per client
      const writers = {};
      for (let conn of this.room.getConnections()) {
        if (exclude?.has(conn)) continue;
        this.sendPerClient(conn, this.buildVisibleSyncPacket(conn, obj, subRoom, this.syncWriter(conn, subRoom, writers)), subRoom);
      }
      return;
    }
    if (subRoom?.interceptorPacket) {
      for (let conn of this.room.getConnections()) {
        if (exclude?.has(conn)) continue;
        this.send(conn, obj, subRoom);
      }
      return;
    }
    let data: string | undefined;
    let compressed: Uint8Array | undefined;
    // Path table format: the pairs are encoded once; only the definitions a client misses differ
    let pathBody: string | undefined;
    let pathCompressed: Map<string, Uint8Array> | undefined;
    for (let conn of this.room.getConnections()) {
      if (exclude?.has(conn)) continue;
      if (this.usesPathFormat(conn, obj)) {
        const table = this.pathTable(subRoom);
        if (pathBody === undefined) {
          table.startPacket();
          pathBody = this.pathPacketBody(obj, table.encode(obj.value));
        }
        const header = table.header(this.pathCursor(conn));
        const pathData = `{"type":"sync",${header}${pathBody}`;
        if (this.shouldCompress(conn, subRoom, pathData, false)) {
          // Clients with the same missing definitions share the same bytes
          pathCompressed ??= new Map();
          let bytes = pathCompressed.get(header);
          if (!bytes) {
            bytes = compressMessage(pathData, subRoom.$compression.level);
            pathCompressed.set(header, bytes);
          }
          conn.send(bytes);
        } else {
          conn.send(pathData);
        }
        continue;
      }
      data ??= JSON.stringify(obj);
      if (this.shouldCompress(conn, subRoom, data, false)) {
        // Compressed once, then the same bytes are sent to every client that asked for it
        compressed ??= compressMessage(data, subRoom.$compression.level);
        conn.send(compressed);
      } else {
        conn.send(data);
      }
    }
  }

  /**
   * Sends a packet built for this client only. Like intercepted packets, it is compressed only
   * with `compression.intercepted`, since each client needs its own compression.
   */
  private sendPerClient(conn: Party.Connection, data: string, subRoom: any) {
    conn.send(
      this.shouldCompress(conn, subRoom, data, true)
        ? this.compressForClient(conn, subRoom, data)
        : data
    );
  }

  /** Path cursor of each connection: the path definitions it already received. */
  private pathCursors = new WeakMap<Party.Connection, PathTableCursor>();

  /** Whether this sync packet is sent to `conn` in the path table format (asked by the client). */
  private usesPathFormat(conn: Party.Connection, obj: any): boolean {
    return obj?.type === "sync"
      && !!(conn.state as any)?.pathFormat
      && obj.value !== null
      && typeof obj.value === "object";
  }

  private pathTable(subRoom: any): PathTable {
    return (subRoom.$pathTable ??= new PathTable(subRoom.pathTableLimit));
  }

  private pathCursor = (conn: Party.Connection): PathTableCursor => {
    let cursor = this.pathCursors.get(conn);
    if (!cursor) {
      cursor = { epoch: -1, known: 0 };
      this.pathCursors.set(conn, cursor);
    }
    return cursor;
  };

  /** End of a path table packet: pairs and the other keys of the packet. */
  private pathPacketBody(obj: any, pairs: string): string {
    return `"p":[${pairs}]` + otherPacketKeys(obj) + "}";
  }

  private pathPacket(conn: Party.Connection, table: PathTable, body: string): string {
    return `{"type":"sync",${table.header(this.pathCursor(conn))}${body}`;
  }

  /** Writer of `conn`'s format, shared through `writers` by the clients of one broadcast. */
  private syncWriter(conn: Party.Connection, subRoom: any, writers: { json?: SyncFragments; paths?: PathSyncFragments }): SyncPacketWriter {
    if ((conn.state as any)?.pathFormat) {
      return (writers.paths ??= new PathSyncFragments(this.pathTable(subRoom), this.pathCursor));
    }
    return (writers.json ??= new SyncFragments());
  }

  /** Sync packets of a room that defines `syncVisibility` are filtered per client. */
  private usesSyncVisibility(obj: any, subRoom: any): boolean {
    return obj?.type === "sync" && typeof subRoom?.syncVisibility === "function";
  }

  /**
   * Builds the sync packet of one client for a room that defines `syncVisibility`.
   *
   * For each collection returned by `syncVisibility(user, conn, patch)`:
   * - an entity that stays visible gets its patch (if it changed);
   * - an entity that becomes visible gets its full state, from `$memoryAll`;
   * - an entity that is no longer visible (or was deleted) gets `"$delete"`.
   * Other keys of the packet are sent to everyone. `syncPacketHeader(user, conn, patch)` adds
   * per-client fields. Fragments are serialized once per broadcast and shared between clients.
   */
  private buildVisibleSyncPacket(conn: Party.Connection, obj: any, subRoom: any, fragments: SyncPacketWriter): string {
    const user = this.getUsersProperty(subRoom)?.()[(conn.state as any)?.publicId];
    const value = obj.value && typeof obj.value === "object" ? obj.value : {};
    const visibility: Record<string, Iterable<string> | null | undefined> =
      subRoom.syncVisibility(user, conn, value) ?? {};

    const states: Map<string, Map<string, Set<string>>> = (subRoom.$syncVisibleEntities ??= new Map());
    let state = states.get(conn.id);
    if (!state) {
      state = new Map();
      states.set(conn.id, state);
    }

    const parts: string[] = [];
    for (const key in value) {
      if (visibility[key] != null) continue;
      parts.push(fragments.field(key, value[key]));
    }

    for (const key in visibility) {
      const visibleIds = visibility[key];
      if (visibleIds == null) continue;
      const patch = value[key];
      const patchEntries = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : undefined;
      const memory = subRoom.$memoryAll?.[key];
      const previous = state.get(key);
      const visible = new Set<string>();
      const entries: string[] = [];

      for (const id of visibleIds) {
        if (visible.has(id)) continue;
        if (previous?.has(id)) {
          const entityPatch = patchEntries?.[id];
          // Deleted entities are removed below, with the ones that left the view
          if (entityPatch === DELETE_TOKEN) continue;
          visible.add(id);
          if (entityPatch !== undefined) {
            entries.push(fragments.entity(key, id, entityPatch, "patch"));
          }
        } else {
          const snapshot = memory?.[id];
          if (snapshot === undefined) continue; // does not exist (anymore)
          visible.add(id);
          entries.push(fragments.entity(key, id, snapshot, "full"));
        }
      }
      if (previous) {
        for (const id of previous) {
          if (!visible.has(id)) entries.push(fragments.deleted(key, id));
        }
      }
      if (entries.length > 0) {
        parts.push(fragments.collection(key, entries));
      }
      state.set(key, visible);
    }

    const header = subRoom.syncPacketHeader?.(user, conn, value);
    if (header) {
      // Added last: like `{ ...value, ...header }`, a header field wins over a packet field
      parts.push(...fragments.header(header));
    }

    return fragments.packet(conn, parts, obj);
  }

  /**
   * @method onStart
   * @async
   * @description Initializes the server and creates the initial room if not in hibernate mode.
   * @returns {Promise<void>}
   * 
   * @example
   * ```typescript
   * async function initServer() {
   *   await server.onStart();
   *   console.log("Server started");
   * }
   * ```
   */

  async onStart() {
    // Only create a room if not in hibernate mode
    // This prevents unnecessary resource allocation for inactive rooms
    if (!this.isHibernate) {
      this.subRoom = await this.createRoom();
    }
  }

  async runGarbageCollector() {
    await this.garbageCollector({ sessionExpiryTime: -1 });
  }

  private async garbageCollector(options: { sessionExpiryTime: number }) {
    const subRoom = await this.getSubRoom();
    if (!subRoom) return;

    const SESSION_EXPIRY_TIME = Number(options.sessionExpiryTime);
    if (!Number.isFinite(SESSION_EXPIRY_TIME)) {
      return;
    }

    // Get active connections
    const activeConnections = [...this.room.getConnections()];
    const activePrivateIds = new Set(activeConnections.map(conn => this.getPrivateId(conn)));

    try {
      // Get all sessions from storage
      const sessions = await this.listStorage<SessionData>(SESSION_PREFIX);
      const users = this.getUsersProperty(subRoom);
      const usersPropName = this.getUsersPropName(subRoom);
      const metrics = subRoom.$storageMetrics as StorageMetrics | undefined;
      if (metrics) {
        metrics.sessionGcRuns += 1;
        metrics.sessionGcScanned += sessions.size;
      }

      // Store valid publicIds from sessions
      const validPublicIds = new Set<string>();
      const expiredPublicIds = new Set<string>();
      const now = Date.now();

      for (const [key, session] of sessions) {
        // Only process session entries
        if (!key.startsWith(SESSION_PREFIX)) continue;

        const privateId = key.slice(SESSION_PREFIX.length);
        const typedSession = session as SessionData;

        // Check if session should be deleted based on:
        // 1. Connection is not active
        // 2. Session is marked as disconnected
        // 3. Session is older than expiry time
        if (!activePrivateIds.has(privateId) &&
          !typedSession.connected &&
          typedSession.disconnectedAt !== undefined &&
          (now - typedSession.disconnectedAt) >= SESSION_EXPIRY_TIME) {
          // Delete expired session
          await this.deleteSession(privateId);
          expiredPublicIds.add(typedSession.publicId);
          if (metrics) {
            metrics.sessionGcExpired += 1;
          }
        } else if (typedSession && typedSession.publicId) {
          // Keep track of valid publicIds from active or recent sessions
          validPublicIds.add(typedSession.publicId);
        }
      }

      await this.repairSessionPublicIndexes(sessions, metrics);

      // Clean up users only if ALL their sessions are expired
      if (users && usersPropName) {
        const currentUsers = users();
        for (const publicId in currentUsers) {
          // Only delete user if they have an expired session and no valid sessions
          if (expiredPublicIds.has(publicId) && !validPublicIds.has(publicId)) {
            delete currentUsers[publicId];
          }
        }
      }

    } catch (error) {
      console.error('Error in garbage collector:', error);
    }
  }

  private scheduleSessionGarbageCollector(sessionExpiryTime: number | undefined, privateId?: string) {
    const normalizedSessionExpiryTime = Number(sessionExpiryTime);
    if (!Number.isFinite(normalizedSessionExpiryTime) || normalizedSessionExpiryTime < 0) {
      return;
    }

    setTimeout(() => {
      if (privateId) {
        void this.expireDisconnectedSession(privateId, normalizedSessionExpiryTime);
        return;
      }
      void this.garbageCollector({ sessionExpiryTime: normalizedSessionExpiryTime });
    }, normalizedSessionExpiryTime);
  }

  private getSessionExpiryTime(subRoom: any) {
    return subRoom?.sessionExpiryTime
      ?? subRoom?.constructor?.prototype?.sessionExpiryTime
      ?? subRoom?.constructor?.sessionExpiryTime;
  }

  private async shouldRunSessionGarbageCollector(sessionExpiryTime: number | undefined) {
    const normalizedSessionExpiryTime = Number(sessionExpiryTime);
    if (!Number.isFinite(normalizedSessionExpiryTime) || normalizedSessionExpiryTime < 0) {
      return false;
    }

    const now = Date.now();
    const lastRun = await this.room.storage.get<number>(SESSION_GC_LAST_RUN_KEY);
    if (lastRun && now - lastRun < normalizedSessionExpiryTime) {
      return false;
    }

    await this.room.storage.put(SESSION_GC_LAST_RUN_KEY, now);
    return true;
  }

  private async shouldRunInterval(key: string, interval: number) {
    const normalizedInterval = Number(interval);
    if (!Number.isFinite(normalizedInterval) || normalizedInterval < 0) {
      return false;
    }

    const now = Date.now();
    const lastRun = await this.room.storage.get<number>(key);
    if (lastRun && now - lastRun < normalizedInterval) {
      return false;
    }

    await this.room.storage.put(key, now);
    return true;
  }

  private async repairSessionPublicIndexes(
    sessions?: Map<string, SessionData>,
    metrics?: StorageMetrics
  ) {
    const sessionEntries = sessions ?? await this.listStorage<SessionData>(SESSION_PREFIX);
    const expected = new Map<string, string[]>();

    for (const [key, session] of sessionEntries) {
      if (!session?.publicId) continue;
      const privateId = key.slice(SESSION_PREFIX.length);
      const privateIds = expected.get(session.publicId) ?? [];
      privateIds.push(privateId);
      expected.set(session.publicId, privateIds);
    }

    const publicIndexes = await this.listStorage<string[]>(SESSION_PUBLIC_PREFIX);
    const writes: Record<string, string[]> = {};
    const deletes: string[] = [];
    let repairs = 0;

    for (const [publicId, privateIds] of expected) {
      privateIds.sort();
      const key = this.sessionPublicKey(publicId);
      const existing = publicIndexes.get(key) ?? [];
      const normalizedExisting = Array.isArray(existing) ? [...existing].sort() : [];
      if (JSON.stringify(normalizedExisting) !== JSON.stringify(privateIds)) {
        writes[key] = privateIds;
        repairs += 1;
      }
    }

    for (const [key] of publicIndexes) {
      const publicId = key.slice(SESSION_PUBLIC_PREFIX.length);
      if (!expected.has(publicId)) {
        deletes.push(key);
        repairs += 1;
      }
    }

    await Promise.all([
      this.putStorageEntries(writes),
      this.deleteStorageKeys(deletes),
    ]);

    if (metrics) {
      metrics.sessionIndexRepairs += repairs;
    }
  }

  private isTransferExpired(transfer: Partial<TransferData> | null | undefined, transferExpiryTime: number) {
    if (!transfer) return true;
    if (!Number.isFinite(transferExpiryTime) || transferExpiryTime < 0) {
      return false;
    }
    const created = Number(transfer.created);
    if (!Number.isFinite(created)) {
      return false;
    }
    return Date.now() - created >= transferExpiryTime;
  }

  private async cleanupExpiredTransfers(transferExpiryTime: number, metrics?: StorageMetrics) {
    if (!Number.isFinite(transferExpiryTime) || transferExpiryTime < 0) {
      return;
    }

    const transfers = await this.listStorage<TransferData>(TRANSFER_PREFIX);
    const expiredKeys: string[] = [];
    for (const [key, transfer] of transfers) {
      if (this.isTransferExpired(transfer, transferExpiryTime)) {
        expiredKeys.push(key);
      }
    }

    await this.deleteStorageKeys(expiredKeys);

    if (metrics) {
      metrics.transferGcRuns += 1;
      metrics.transferGcScanned += transfers.size;
      metrics.transferGcExpired += expiredKeys.length;
    }
  }

  private async expireDisconnectedSession(privateId: string, sessionExpiryTime: number) {
    const session = await this.getSession(privateId);
    if (!session || session.connected || session.disconnectedAt === undefined) {
      return;
    }

    if (this.hasActiveSessionConnection(privateId)) {
      return;
    }

    const elapsed = Date.now() - session.disconnectedAt;
    if (elapsed < sessionExpiryTime) {
      setTimeout(() => {
        void this.expireDisconnectedSession(privateId, sessionExpiryTime);
      }, sessionExpiryTime - elapsed);
      return;
    }

    await this.deleteSession(privateId);

    const privateIds = await this.getSessionPrivateIds(session.publicId);
    for (const otherPrivateId of privateIds) {
      const otherSession = await this.getSession(otherPrivateId);
      if (otherSession?.publicId === session.publicId) {
        return;
      }
    }

    const subRoom = await this.getSubRoom();
    const users = this.getUsersProperty(subRoom);
    if (users?.()[session.publicId]) {
      delete users()[session.publicId];
    }
  }

  /**
   * @method createRoom
   * @private
   * @async
   * @param {CreateRoomOptions} [options={}] - Options for creating the room.
   * @returns {Promise<Object>} The created room instance.
   * 
   * @example
   * ```typescript
   * // This method is private and called internally
   * async function internalCreateRoom() {
   *   const room = await this.createRoom({ getMemoryAll: true });
   *   console.log("Room created:", room);
   * }
   * ```
   */
  private async createRoom(options: CreateRoomOptions = {}) {
    let instance
    let init = true
    let initPersist = true

    // Find the appropriate room based on the current room ID
    for (let room of this.rooms) {
      const params = extractParams(room.path, this.room.id);
      if (params) {
        instance = new room(this.room, params);
        break;
      }
    }

    if (!instance) {
      return null;
    }

    // Load the room's memory from storage
    // This ensures persistence across server restarts
    const loadMemory = async () => {
      const startedAt = Date.now();
      const metrics = instance.$storageMetrics as StorageMetrics;
      const root = await this.loadStatePath(".");
      const memory = await this.listStorage(STATE_PREFIX);
      metrics.loadStateKeys = memory.size;
      const tmpObject: any = root || {};
      for (let [storageKey, value] of memory) {
        const key = storageKey.slice(STATE_PREFIX.length);
        if (key === ".") {
          continue;
        }
        dset(tmpObject, key, value);
      }

      if (root === undefined && memory.size === 0) {
        const legacyRoot = await this.room.storage.get(".");
        const legacyMemory = await this.room.storage.list();
        const legacyObject: any = legacyRoot || {};
        const migratedEntries: Array<[string, any]> = [];
        const legacyDeleteKeys: string[] = [];

        if (legacyRoot !== undefined) {
          migratedEntries.push([".", legacyRoot]);
          legacyDeleteKeys.push(".");
        }

        for (let [key, value] of legacyMemory) {
          if (key === "." || this.isInternalStorageKey(key)) {
            continue;
          }
          dset(legacyObject, key, value);
          migratedEntries.push([key, value]);
          legacyDeleteKeys.push(key);
        }

        metrics.loadLegacyKeys = migratedEntries.length;
        await this.putStorageEntries(
          Object.fromEntries(
            migratedEntries.map(([path, value]) => [this.stateKey(path), value])
          )
        );
        if (legacyDeleteKeys.length > 0) {
          await this.deleteStorageKeys(legacyDeleteKeys);
        }
        const restoredLegacyObject = await this.restoreStorageSnapshot(instance, legacyObject, {
          legacy: true,
        });
        load(instance, restoredLegacyObject, true);
        if (this.containsDeleteToken(restoredLegacyObject)) {
          await this.compactStateStorage(instance);
        }
        metrics.loadMs = Date.now() - startedAt;
        return;
      }

      const restoredObject = await this.restoreStorageSnapshot(instance, tmpObject, {
        legacy: false,
      });
      load(instance, restoredObject, true);
      if (this.containsDeleteToken(restoredObject)) {
        await this.compactStateStorage(instance);
      }
      metrics.loadMs = Date.now() - startedAt;
    };

    instance.$memoryAll = {}
    const compressionOption = instance["compression"];
    instance.$compression = compressionOption
      ? {
          threshold: 512,
          level: 1,
          intercepted: false,
          ...(typeof compressionOption === "object" ? compressionOption : {}),
        }
      : null;
    instance.$storageMetrics = this.createStorageMetrics();
    const shouldPersistState = instance["persistState"] !== false;
    instance.$autoSync = instance["autoSync"] !== false; // Default to true
    instance.$pendingSync = new Map<string, any>();
    instance.$pendingEvents = new Map<string, any[]>(); // Volatile events waiting for $applySync() when autoSync is disabled
    instance.$pendingInitialSync = new Map<Party.Connection, string>(); // Store connections waiting for initial sync with their publicId
    instance.$send = (conn: Party.Connection, obj: any) => {
      return this.send(conn, obj, instance)
    }
    instance.$broadcast = (obj: any) => {
      return this.broadcast(obj, instance)
    }
    /**
     * Applies pending synchronization changes by broadcasting them to all clients.
     * This method is useful when autoSync is disabled and you want to manually trigger synchronization.
     * 
     * @method $applySync
     * @description Broadcasts all pending synchronization changes and clears the pending queue.
     * If there are pending changes, they are merged with $memoryAll and broadcast. If there are no
     * pending changes, it broadcasts the current state from $memoryAll (useful for forcing a full sync).
     * Also sends initial sync to connections that were waiting for it (with their pId).
     * 
     * @example
     * ```typescript
     * // Disable auto sync
     * instance.$autoSync = false;
     * 
     * // Make some changes
     * instance.count.set(10);
     * instance.text.set('hello');
     * 
     * // Manually apply sync when ready
     * instance.$applySync();
     * ```
     */
    instance.$applySync = () => {
      // Changes made in the current task are still waiting for the batched sync:
      // take them now, so that `x.set(1); $applySync()` sends them.
      flushBatchedSync();
      let packet: any;
      const events = takeEvents(instance.$pendingEvents);
      if (instance.$pendingSync.size > 0) {
        // buildObject also merges the changes into $memoryAll
        packet = buildObject(instance.$pendingSync, instance.$memoryAll);
        instance.$pendingSync.clear();
      } else {
        // No pending changes, broadcast current state from memory
        packet = instance.$memoryAll;
      }
      
      // Send initial sync to connections that were waiting for it (with their pId)
      const pendingConnections = new Set<Party.Connection>(instance.$pendingInitialSync.keys());
      for (const [conn, publicId] of instance.$pendingInitialSync) {
        // A client waiting for its initial sync needs the whole state, not only the changes
        this.send(conn, {
          type: "sync",
          value: {
            pId: publicId,
            ...instance.$memoryAll,
          },
          ...(events ? { events } : {}),
        }, instance);
      }
      instance.$pendingInitialSync.clear();
      
      // Broadcast to all other connections (excluding those that just received initial sync)
      this.broadcast({
        type: "sync",
        value: packet,
        ...(events ? { events } : {}),
      }, instance, pendingConnections);
    }
    instance.$sessionTransfer = async (conn: Party.Connection, targetRoomId: string) => {
      let user: any;
      
      const signal = this.getUsersProperty(instance);
      
      if (!signal) {
        console.error('[sessionTransfer] `users` property not defined in the room.');
        return null;
      }
      
      const { publicId } = conn.state as any;
      user = signal()[publicId];

      if (!user) {
        console.error(`[sessionTransfer] User with publicId ${publicId} not found.`);
        return null;
      }

      const sessionEntry = await this.getSessionEntryByPublicId(publicId);
      const userSession = sessionEntry?.session;
      const privateId = sessionEntry?.privateId ?? null;

      if (!userSession || !privateId) {
        console.error(`[sessionTransfer] Session for publicId ${publicId} not found.`);
        return null;
      }

      const usersPropName = this.getUsersPropName(instance);
      if (!usersPropName) {
        console.error('[sessionTransfer] `users` property not defined in the room.');
        return null;
      }

      // Create a snapshot of the user state
      const userSnapshot = createStatesSnapshotDeep(user);

      const transferData = {
        privateId,
        userSnapshot,
        sessionState: userSession.state,
        publicId
      };

      try {
        const targetRoomParty = await this.room.context.parties.main.get(targetRoomId);
        const response = await targetRoomParty.fetch('/session-transfer', {
          method: 'POST',
          body: JSON.stringify(transferData),
          headers: {
            'Content-Type': 'application/json'
          }
        });

        if (!response.ok) {
          throw new Error(`Transfer request failed: ${await response.text()}`);
        }

        const { transferToken } = await response.json();
   
        return transferToken;
      } catch (error) {
        console.error(`[sessionTransfer] Failed to transfer session to room ${targetRoomId}:`, error);
        return null;
      }
    };

    // Sync callback: Broadcast changes to all clients or store them for manual sync.
    // Volatile events (`event()`) travel in the same packet under `events`
    // and are never merged into $memoryAll nor persisted.
    const syncCb = (values: Map<string, any>, eventsQueue: Map<string, any[]>) => {
      if (values.size === 0 && eventsQueue.size === 0) {
        return;
      }
      const skipInit = init && this.isHibernate;
      // The broadcast path below merges into $memoryAll itself (buildObject)
      if (options.getMemoryAll && (skipInit || !instance.$autoSync)) {
        buildObject(values, instance.$memoryAll);
      }
      // During initialization in hibernate mode, skip entirely
      if (skipInit) {
        init = false;
        eventsQueue.clear();
        return;
      }
      
      // If autoSync is disabled, store changes in pendingSync instead of broadcasting
      if (!instance.$autoSync) {
        // Merge pending changes into $pendingSync
        for (const [path, value] of values) {
          instance.$pendingSync.set(path, value);
        }
        values.clear();
        for (const [path, payloads] of eventsQueue) {
          const pending = instance.$pendingEvents.get(path);
          if (pending) {
            pending.push(...payloads);
          } else {
            instance.$pendingEvents.set(path, [...payloads]);
          }
        }
        eventsQueue.clear();
        return;
      }
      
      // Auto sync: broadcast immediately (even during init if autoSync is enabled)
      const packet = buildObject(values, instance.$memoryAll);
      const events = takeEvents(eventsQueue);
      this.broadcast(
        {
          type: "sync",
          value: packet,
          ...(events ? { events } : {}),
        },
        instance
      );
      values.clear();
    }


    const flushPersist = async (values: Map<string, any>) => {
      const startedAt = Date.now();
      const stateWrites: Record<string, any> = {};
      const deleteTasks: Promise<void>[] = [];
      let hasDeletes = false;
      for (let [path, value] of values) {
        const _instance =
          path == "." ? instance : getByPath(instance, path);
        if (value == DELETE_TOKEN) {
          hasDeletes = true;
          deleteTasks.push(this.deleteStatePath(path));
        } else {
          const itemValue = _instance?.$snapshot
            ? createStatesSnapshot(_instance)
            : value;
          stateWrites[this.stateKey(path)] = itemValue;
        }
      }
      await Promise.all([
        this.putStorageEntries(stateWrites),
        ...deleteTasks,
      ]);
      if (hasDeletes) {
        await this.compactStateStorage(instance);
      }
      const metrics = instance.$storageMetrics as StorageMetrics | undefined;
      if (metrics) {
        metrics.persistFlushes += 1;
        metrics.persistWrites += Object.keys(stateWrites).length;
        metrics.persistDeletes += deleteTasks.length;
        metrics.persistLastFlushMs = Date.now() - startedAt;
      }
    }

    let persistQueue = Promise.resolve();

    // Persist callback: Save changes to storage
    const persistCb = async (values: Map<string, any>) => {
      if (initPersist) {
        values.clear();
        return;
      }

      const valuesSnapshot = new Map(values);
      values.clear();

      persistQueue = persistQueue.then(
        () => flushPersist(valuesSnapshot),
        () => flushPersist(valuesSnapshot)
      );
      await persistQueue;
    }

    // Persist changes in batches. Without throttleStorage, all changes of the same task are
    // written together. With throttleStorage, writes are debounced, but never delayed more than
    // throttleStorageMaxWait (default 10 × throttleStorage) while the state keeps changing.
    let persistValuesRef: Map<string, any> | null = null;
    const flushPersistValues = () => {
      if (persistValuesRef?.size) {
        void persistCb(persistValuesRef);
      }
    };
    const throttleStorage = instance["throttleStorage"] || 0;
    const schedulePersist = throttleStorage > 0
      ? debounce(
          flushPersistValues,
          throttleStorage,
          instance["throttleStorageMaxWait"] ?? throttleStorage * 10
        )
      : batch(flushPersistValues);
    const batchedPersist = (values: Map<string, any>) => {
      if (initPersist) {
        values.clear();
        return;
      }
      persistValuesRef = values;
      schedulePersist();
    };

    const disabledPersist = (values: Map<string, any>) => {
      values.clear();
    };

    // Changes made in the same task are sent as one packet (at the end of the task),
    // and with throttleSync at most one packet per window. State changes and events
    // share this flush, so an event and the state change emitted with it arrive together.
    let syncValuesRef: Map<string, any> = new Map();
    let syncEventsRef: Map<string, any[]> = new Map();
    const flushBatchedSync = () => {
      syncCb(syncValuesRef, syncEventsRef);
    };
    const scheduleSync = batch(flushBatchedSync, instance["throttleSync"] || 0);

    syncClass(instance, {
      onSync: (values) => {
        syncValuesRef = values;
        scheduleSync();
      },
      onEvent: (events) => {
        syncEventsRef = events;
        scheduleSync();
      },
      onPersist: shouldPersistState ? batchedPersist : disabledPersist,
    });

    if (shouldPersistState) {
      await loadMemory();
    }

    initPersist = false
    init = false; // Allow syncs after initialization is complete

    return instance
  }

  /**
   * @method getSubRoom
   * @private
   * @async
   * @param {Object} [options={}] - Options for getting the sub-room.
   * @returns {Promise<Object>} The sub-room instance.
   * 
   * @example
   * ```typescript
   * // This method is private and called internally
   * async function internalGetSubRoom() {
   *   const subRoom = await this.getSubRoom();
   *   console.log("Sub-room retrieved:", subRoom);
   * }
   * ```
   */
  private async getSubRoom(options = {}): Promise<any | null> {
    let subRoom // instance of the room or null
    if (this.isHibernate) {
      subRoom = await this.createRoom(options)
    }
    else {
      subRoom = this.subRoom
    }
    return subRoom
  }

  /**
   * @method getUsersProperty
   * @private
   * @param {Object} subRoom - The sub-room instance.
   * @returns {Object|null} The users property of the sub-room, or null if not found.
   * 
   * @example
   * ```typescript
   * // This method is private and called internally
   * function internalGetUsers(subRoom) {
   *   const users = this.getUsersProperty(subRoom);
   *   console.log("Users:", users);
   * }
   * ```
   */

  private getUsersProperty(subRoom) {
    const meta = subRoom.constructor["_propertyMetadata"];
    const propId = meta?.get("users");
    if (propId) {
      return subRoom[propId];
    }
    return null;
  }

  private getUsersPropName(subRoom) {
    if (!subRoom) return null;
    const metadata = subRoom.constructor._propertyMetadata;
    if (!metadata) return null;
    return metadata.get("users");
  }

  /**
   * Retrieves the connection status property from a user object.
   * 
   * @param {any} user - The user object to get the connection property from.
   * @returns {Function|null} - The connection property signal function or null if not found.
   * @private
   */
  private getUserConnectionProperty(user: any): WritableSignal<boolean> | null {
    if (!user) return null;
    
    const metadata = user.constructor._propertyMetadata;
    if (!metadata) return null;
    
    const connectedPropName = metadata.get("connected");
    if (!connectedPropName) return null;

    return user[connectedPropName];
  }
  
  /**
   * Updates a user's connection status in the signal.
   * 
   * @param {any} user - The user object to update.
   * @param {boolean} isConnected - The new connection status.
   * @returns {boolean} - Whether the update was successful.
   * @private
   */
  private updateUserConnectionStatus(user: any, isConnected: boolean): boolean {
    const connectionSignal = this.getUserConnectionProperty(user);

    if (connectionSignal) {
      connectionSignal.set(isConnected);
      return true;
    }
    
    return false;
  }

  /**
   * @method getSession
   * @private
   * @param {string} privateId - The private ID of the session.
   * @returns {Promise<Object|null>} The session object, or null if not found.
   * 
   * @example
   * ```typescript
   * const session = await server.getSession("privateId");
   * console.log(session);
   * ```
   */
  async getSession(privateId: string): Promise<SessionData | null> {
    if (!privateId) return null;
    try {
      const session = await this.room.storage.get(this.sessionKey(privateId));
      return session as SessionData | null;
    } catch (e) {
      return null;
    }
  }

  private async getSessionPrivateIds(publicId: string): Promise<string[]> {
    if (!publicId) return [];
    const privateIds = await this.room.storage.get<string[]>(this.sessionPublicKey(publicId));
    return Array.isArray(privateIds) ? privateIds : [];
  }

  private async saveSessionPrivateIds(publicId: string, privateIds: string[]) {
    const key = this.sessionPublicKey(publicId);
    if (privateIds.length === 0) {
      await this.room.storage.delete(key);
      return;
    }
    await this.room.storage.put(key, privateIds);
  }

  private async addSessionToPublicIndex(privateId: string, publicId: string) {
    const privateIds = await this.getSessionPrivateIds(publicId);
    if (privateIds.includes(privateId)) {
      return;
    }
    await this.saveSessionPrivateIds(publicId, [...privateIds, privateId]);
  }

  private async removeSessionFromPublicIndex(privateId: string, publicId: string) {
    const privateIds = await this.getSessionPrivateIds(publicId);
    await this.saveSessionPrivateIds(
      publicId,
      privateIds.filter((id) => id !== privateId)
    );
  }

  private async getSessionEntryByPublicId(publicId: string): Promise<{ privateId: string; session: SessionData } | null> {
    const indexedPrivateIds = await this.getSessionPrivateIds(publicId);
    const stalePrivateIds: string[] = [];

    for (const privateId of indexedPrivateIds) {
      const session = await this.getSession(privateId);
      if (session?.publicId === publicId) {
        return { privateId, session };
      }
      stalePrivateIds.push(privateId);
    }

    if (stalePrivateIds.length) {
      await this.saveSessionPrivateIds(
        publicId,
        indexedPrivateIds.filter((id) => !stalePrivateIds.includes(id))
      );
    }

    const sessions = await this.listStorage<SessionData>(SESSION_PREFIX);
    for (const [key, session] of sessions) {
      const privateId = key.slice(SESSION_PREFIX.length);
      if (session?.publicId) {
        await this.addSessionToPublicIndex(privateId, session.publicId);
      }
      if (session?.publicId === publicId) {
        return { privateId, session };
      }
    }

    return null;
  }

  private async saveSession(privateId: string, data: SessionData) {
    const existingSession = await this.getSession(privateId);
    const sessionData = {
      ...data,
      created: data.created || Date.now(),
      connected: data.connected !== undefined ? data.connected : true
    };
    await this.room.storage.put(this.sessionKey(privateId), sessionData);
    if (existingSession?.publicId && existingSession.publicId !== sessionData.publicId) {
      await this.removeSessionFromPublicIndex(privateId, existingSession.publicId);
    }
    await this.addSessionToPublicIndex(privateId, sessionData.publicId);
  }

  private async updateSessionConnection(privateId: string, connected: boolean) {
    const session = await this.getSession(privateId);
    if (session) {
      const nextSession = { ...session, connected };
      if (connected) {
        delete nextSession.disconnectedAt;
      } else {
        nextSession.disconnectedAt = Date.now();
      }
      if (!await this.getSession(privateId)) {
        return;
      }
      await this.saveSession(privateId, nextSession);
    }
  }

  /**
   * @method deleteSession
   * @private
   * @param {string} privateId - The private ID of the session to delete.
   * @returns {Promise<void>}
   * 
   * @example
   * ```typescript
   * await server.deleteSession("privateId");
   * ```
   */
  async deleteSession(privateId: string) {
    const session = await this.getSession(privateId);
    await this.room.storage.delete(this.sessionKey(privateId));
    if (session?.publicId) {
      await this.removeSessionFromPublicIndex(privateId, session.publicId);
    }
  }

  async onConnectClient(conn: Party.Connection, ctx: Party.ConnectionContext) {
    const subRoom = await this.getSubRoom({
      getMemoryAll: true,
    })

    if (!subRoom) {
      conn.close();
      return;
    }

    const sessionExpiryTime = this.getSessionExpiryTime(subRoom);
    if (await this.shouldRunSessionGarbageCollector(sessionExpiryTime)) {
      await this.garbageCollector({ sessionExpiryTime });
    }
    const transferExpiryTime = this.getTransferExpiryTime(subRoom);
    if (await this.shouldRunInterval(TRANSFER_GC_LAST_RUN_KEY, transferExpiryTime)) {
      await this.cleanupExpiredTransfers(
        transferExpiryTime,
        subRoom.$storageMetrics as StorageMetrics | undefined
      );
    }

    // Check room guards
    const roomGuards = subRoom.constructor['_roomGuards'] || [];
    for (const guard of roomGuards) {
      const isAuthorized = await guard(conn, ctx, this.room);
      if (!isAuthorized) {
        conn.close();
        return;
      }
    }

    // Handle session transfer
    let transferToken = null;
    let wantsCompression = false;
    let readsCompressionStream = false;
    let wantsPathFormat = false;
    if (ctx.request?.url) {
      const url = new URL(ctx.request.url);
      transferToken = url.searchParams.get('transferToken');
      wantsCompression = url.searchParams.get(COMPRESSION_QUERY_PARAM) === COMPRESSION_QUERY_VALUE;
      readsCompressionStream = url.searchParams.get(COMPRESSION_STREAM_QUERY_PARAM) === COMPRESSION_STREAM_QUERY_VALUE;
      wantsPathFormat = url.searchParams.get(PATH_FORMAT_QUERY_PARAM) === PATH_FORMAT_QUERY_VALUE;
    }
    let transferData: any = null;
    if (transferToken) {
      const transferKey = this.transferKey(transferToken);
      transferData = await this.room.storage.get<TransferData>(transferKey);
      if (transferData) {
        if (this.isTransferExpired(transferData, transferExpiryTime)) {
          transferData = null;
        }
        await this.room.storage.delete(transferKey);
      }
    }

    // Check for existing session
    const requestedPrivateId = this.getPrivateId(conn);
    const privateId = transferData?.privateId || requestedPrivateId;
    const existingSession = await this.getSession(privateId)

    // Generate IDs
    const publicId = existingSession?.publicId || transferData?.publicId || generateShortUUID();

    let user = null;
    const signal = this.getUsersProperty(subRoom);
    const usersPropName = this.getUsersPropName(subRoom);
    const shouldPersistState = subRoom["persistState"] !== false;

    if (signal) {
      const { classType } = signal.options;
      const createUser = async (id: string, snapshot?: any) => {
        const nextUser = this.createUserFromClassType(classType, conn, ctx);
        signal()[id] = nextUser;
        if (snapshot !== undefined) {
          load(nextUser, snapshot, true);
        }
        if (shouldPersistState) {
          const persistedSnapshot = createStatesSnapshotDeep(nextUser);
          await this.saveStatePath(`${usersPropName}.${id}`, persistedSnapshot);
        }
        return nextUser;
      };

      // Restore state if exists
      if (!existingSession?.publicId) {
        // Check if we have a transferred user already restored
        if (transferData?.restored && signal()[publicId]) {
          user = signal()[publicId];
        } else if (transferData?.restored && transferData.userSnapshot !== undefined) {
          user = await createUser(publicId, transferData.userSnapshot);
        } else {
          user = await createUser(publicId);
        }
      }
      else {
        user = signal()[existingSession.publicId];
        if (!user) {
          const snapshot = transferData?.publicId === existingSession.publicId
            ? transferData.userSnapshot
            : undefined;
          user = await createUser(existingSession.publicId, snapshot);
        }
      }

      // Only store new session if it doesn't exist
      if (!existingSession) {
        // Use the transferred privateId if available, otherwise use connection id
        await this.saveSession(privateId, {
          publicId
        });
      }
      else {
        await this.updateSessionConnection(privateId, true);
      }
    }
    // Update user connection status if applicable
    this.updateUserConnectionStatus(user, true);

     // Store both IDs in connection state
     conn.setState({
      ...conn.state,
      publicId,
      privateId,
      // The client accepts compressed messages (only used if the room enables compression)
      ...(wantsCompression ? { compression: true } : {}),
      // ... and reads stream messages (one DEFLATE stream per connection)
      ...(wantsCompression && readsCompressionStream ? { compressionStream: true } : {}),
      // The client reads sync packets in the path table format
      ...(wantsPathFormat ? { pathFormat: true } : {}),
    });

    // Call the room's onJoin method if it exists
    await awaitReturn(subRoom["onJoin"]?.(user, conn, ctx));

    // Send initial sync data with both IDs to the new connection
    if (subRoom.$autoSync) {
      // Auto sync enabled: send immediately
      this.send(conn, {
        type: "sync",
        value: {
          pId: publicId,
          ...subRoom.$memoryAll,
        },
      }, subRoom);
    } else {
      // Auto sync disabled: store connection to receive sync on next $applySync()
      subRoom.$pendingInitialSync.set(conn, publicId);
    }
  }

  /**
   * @method onConnect
   * @async
   * @param {Party.Connection} conn - The connection object for the new user.
   * @param {Party.ConnectionContext} ctx - The context of the connection.
   * @description Handles a new user connection, creates a user object, and sends initial sync data.
   * @returns {Promise<void>}
   * 
   * @example
   * ```typescript
   * server.onConnect = async (conn, ctx) => {
   *   await server.onConnect(conn, ctx);
   *   console.log("New user connected:", conn.id);
   * };
   * ```
   */
  async onConnect(conn: Party.Connection, ctx: Party.ConnectionContext) {
    if (ctx.request?.headers.has('x-shard-id')) {
      if (!this.isAuthorizedShardRequest(ctx.request)) {
        conn.close();
        return;
      }
      this.onConnectShard(conn, ctx);
    }
    else {
      await this.onConnectClient(conn, ctx);
    }
  }

  private isAuthorizedShardRequest(req?: Party.Request) {
    const shardSecret = this.room.env.SHARD_SECRET;
    return typeof shardSecret === 'string'
      && shardSecret.length > 0
      && req?.headers.get('x-access-shard') === shardSecret;
  }

  /**
   * @method onConnectShard
   * @private
   * @param {Party.Connection} conn - The connection object for the new shard.
   * @param {Party.ConnectionContext} ctx - The context of the shard connection.
   * @description Handles a new shard connection, setting up the necessary state.
   * @returns {void}
   */
  onConnectShard(conn: Party.Connection, ctx: Party.ConnectionContext) {
    // Set shard metadata in connection state
    const shardId = ctx.request?.headers.get('x-shard-id') || 'unknown-shard';
    const worldId = ctx.request?.headers.get('x-shard-world-id') || 'world-default';
    conn.setState({
      shard: true,
      shardId,
      worldId,
      clients: new Map() // Track clients connected through this shard
    });
  }

  /**
   * @method onMessage
   * @async
   * @param {string} message - The message received from a user or shard.
   * @param {Party.Connection} sender - The connection object of the sender.
   * @description Processes incoming messages, handling differently based on if sender is shard or client.
   * @returns {Promise<void>}
   */
  async onMessage(message: string, sender: Party.Connection) {
    // Check if message is from a shard
    if (sender.state && (sender.state as any).shard) {
      await this.handleShardMessage(message, sender);
      return;
    }

    // Regular client message handling
    let json
    try {
      json = JSON.parse(message)
    }
    catch (e) {
      return;
    }

    // Validate incoming messages
    const result = Message.safeParse(json);
    if (!result.success) {
      return;
    }

    const subRoom = await this.getSubRoom()

    if (!subRoom) {
      console.warn("Room not found");
      return;
    }

    // Check room guards
    const roomGuards = subRoom.constructor['_roomGuards'] || [];
    for (const guard of roomGuards) {
      const isAuthorized = await guard(sender, result.data.value, this.room);
      if (!isAuthorized) {
        return;
      }
    }

    const actions = subRoom.constructor["_actionMetadata"];
    const signal = this.getUsersProperty(subRoom);
    const { publicId } = sender.state as any;
    const user = signal?.()[publicId];
    const actionName = actions?.get(result.data.action);
    if (actionName) {

      // Check all guards if they exist
      const guards = subRoom.constructor['_actionGuards']?.get(actionName.key) || [];
      for (const guard of guards) {
        const isAuthorized = await guard(sender, result.data.value, this.room);
        if (!isAuthorized) {
          return;
        }
      }

      // Validate action body if a validation schema is defined
      if (actionName.bodyValidation) {
        const bodyResult = actionName.bodyValidation.safeParse(
          result.data.value
        );
        if (!bodyResult.success) {
          return;
        }
      }
      // Execute the action
      await awaitReturn(
        subRoom[actionName.key](user, result.data.value, sender)
      );
      return;
    }

    const unhandledAction = subRoom.constructor["_unhandledActionMetadata"];
    if (unhandledAction) {
      const guards = subRoom.constructor['_actionGuards']?.get(unhandledAction.key) || [];
      for (const guard of guards) {
        const isAuthorized = await guard(sender, result.data, this.room);
        if (!isAuthorized) {
          return;
        }
      }

      await awaitReturn(
        subRoom[unhandledAction.key](user, result.data, sender)
      );
    }
  }

  /**
   * @method handleShardMessage
   * @private
   * @async
   * @param {string} message - The message received from a shard.
   * @param {Party.Connection} shardConnection - The connection object of the shard.
   * @description Processes messages from shards, extracting client information.
   * @returns {Promise<void>}
   */
  private async handleShardMessage(message: string, shardConnection: Party.Connection) {
    let parsedMessage;
    try {
      parsedMessage = JSON.parse(message);
    } catch (e) {
      console.error("Error parsing shard message:", e);
      return;
    }

    const shardState = shardConnection.state as any;
    const clients = shardState.clients;

    switch (parsedMessage.type) {
      case 'shard.clientConnected':
        // Handle new client connection through shard
        await this.handleShardClientConnect(parsedMessage, shardConnection);
        break;

      case 'shard.clientMessage':
        // Handle message from a client through shard
        await this.handleShardClientMessage(parsedMessage, shardConnection);
        break;

      case 'shard.clientDisconnected':
        // Handle client disconnection through shard
        await this.handleShardClientDisconnect(parsedMessage, shardConnection);
        break;

      default:
        console.warn(`Unknown shard message type: ${parsedMessage.type}`);
    }
  }

  /**
   * @method handleShardClientConnect
   * @private
   * @async
   * @param {Object} message - The client connection message from a shard.
   * @param {Party.Connection} shardConnection - The connection object of the shard.
   * @description Handles a new client connection via a shard.
   * @returns {Promise<void>}
   */
  private async handleShardClientConnect(message: any, shardConnection: Party.Connection) {
    const { privateId, requestInfo } = message;
    const shardState = shardConnection.state as any;

    // Create a virtual connection context for the client
    const virtualContext: Party.ConnectionContext = {
      request: requestInfo ? {
        headers: new Headers(requestInfo.headers),
        method: requestInfo.method,
        url: requestInfo.url
      } as unknown as Party.Request : undefined
    };

    // Create a virtual connection for the client
    const virtualConnection: Partial<Party.Connection> = {
      id: privateId,
      send: (data: string) => {
        // Forward to the actual client through the shard
        shardConnection.send(JSON.stringify({
          targetClientId: privateId,
          data
        }));
      },
      state: {},
      setState: (state: unknown) => {
        // Store client state in the shard's client map
        const clients = shardState.clients;
        const currentState = clients.get(privateId) || {};
        const mergedState = Object.assign({}, currentState, state as object);
        clients.set(privateId, mergedState);

        // Update our virtual connection's state reference
        virtualConnection.state = clients.get(privateId);
        return virtualConnection.state as any;
      },
      close: () => {
        // Send close command to the shard
        shardConnection.send(JSON.stringify({
          type: 'shard.closeClient',
          privateId
        }));

        // Clean up virtual connection
        if (shardState.clients) {
          shardState.clients.delete(privateId);
        }
      }
    };

    // Initialize the client's state in the shard state
    if (!shardState.clients.has(privateId)) {
      shardState.clients.set(privateId, {});
    }

    // Now handle this virtual connection as a regular client connection
    await this.onConnectClient(virtualConnection as Party.Connection, virtualContext);
  }

  /**
   * @method handleShardClientMessage
   * @private
   * @async
   * @param {Object} message - The client message from a shard.
   * @param {Party.Connection} shardConnection - The connection object of the shard.
   * @description Handles a message from a client via a shard.
   * @returns {Promise<void>}
   */
  private async handleShardClientMessage(message: any, shardConnection: Party.Connection) {
    const { privateId, publicId, payload } = message;
    const shardState = shardConnection.state as any;
    const clients = shardState.clients;

    // Get or create virtual connection for this client
    if (!clients.has(privateId)) {
      console.warn(`Received message from unknown client ${privateId}, creating virtual connection`);
      clients.set(privateId, { publicId });
    }

    // Create a virtual connection for the client
    const virtualConnection: Partial<Party.Connection> = {
      id: privateId,
      send: (data: string) => {
        // Forward to the actual client through the shard
        shardConnection.send(JSON.stringify({
          targetClientId: privateId,
          data
        }));
      },
      state: clients.get(privateId),
      setState: (state: unknown) => {
        const currentState = clients.get(privateId) || {};
        const mergedState = Object.assign({}, currentState, state as object);
        clients.set(privateId, mergedState);
        virtualConnection.state = clients.get(privateId);
        return virtualConnection.state as any;
      },
      close: () => {
        shardConnection.send(JSON.stringify({
          type: 'shard.closeClient',
          privateId
        }));

        if (shardState.clients) {
          shardState.clients.delete(privateId);
        }
      }
    };

    // Process the payload using the regular message handler
    const payloadString = typeof payload === 'string' ? payload : JSON.stringify(payload);
    await this.onMessage(payloadString, virtualConnection as Party.Connection);
  }

  /**
   * @method handleShardClientDisconnect
   * @private
   * @async
   * @param {Object} message - The client disconnection message from a shard.
   * @param {Party.Connection} shardConnection - The connection object of the shard.
   * @description Handles a client disconnection via a shard.
   * @returns {Promise<void>}
   */
  private async handleShardClientDisconnect(message: any, shardConnection: Party.Connection) {
    const { privateId, publicId } = message;
    const shardState = shardConnection.state as any;
    const clients = shardState.clients;

    // Get client state
    const clientState = clients.get(privateId);
    if (!clientState) {
      console.warn(`Disconnection for unknown client ${privateId}`);
      return;
    }

    // Create a virtual connection for the client one last time
    const virtualConnection: Partial<Party.Connection> = {
      id: privateId,
      send: () => { }, // No-op since client is disconnecting
      state: clientState,
      setState: () => {
        // No-op since client is disconnecting
        return {} as any;
      },
      close: () => { }
    };

    // Handle disconnection with the regular onClose handler
    await this.onClose(virtualConnection as Party.Connection);

    // Clean up
    clients.delete(privateId);
  }

  /**
   * @method onClose
   * @async
   * @param {Party.Connection} conn - The connection object of the disconnecting user.
   * @description Handles user disconnection, removing them from the room and triggering the onLeave event..
   * @returns {Promise<void>}
   * 
   * @example
   * ```typescript
   * server.onClose = async (conn) => {
   *   await server.onClose(conn);
   *   console.log("User disconnected:", conn.id);
   * };
   * ```
   */
  async onClose(conn: Party.Connection) {
    const subRoom = await this.getSubRoom()

    if (!subRoom) {
      return;
    }

    // Clean up pending initial sync for this connection
    if (subRoom.$pendingInitialSync) {
      subRoom.$pendingInitialSync.delete(conn);
    }
    // Forget what this connection could see (syncVisibility)
    subRoom.$syncVisibleEntities?.delete(conn.id);
    // Free its compression stream
    this.compressors.get(conn)?.close();
    this.compressors.delete(conn);

    const signal = this.getUsersProperty(subRoom);

    if (!conn.state) {
      return;
    }

    const privateId = this.getPrivateId(conn);
    const { publicId } = conn.state as any;
    const user = signal?.()[publicId];

    if (!user) return;

    if (this.hasActiveSessionConnection(privateId)) {
      return;
    }

    // Mark session as disconnected instead of deleting it
    await this.updateSessionConnection(privateId, false);
    this.scheduleSessionGarbageCollector(this.getSessionExpiryTime(subRoom), privateId);

    // Update user connection status in the signal
    const connectionUpdated = this.updateUserConnectionStatus(user, false);

    await awaitReturn(subRoom["onLeave"]?.(user, conn));
    
    // Only broadcast disconnection if we couldn't update the connection signal
    if (!connectionUpdated) {
      // Broadcast user disconnection the old way
      this.broadcast({
        type: "user_disconnected",
        value: { publicId }
      }, subRoom);
    }
  }

  async onAlarm() {
    const subRoom = await this.getSubRoom()
    await awaitReturn(subRoom["onAlarm"]?.(subRoom));
  }

  async onError(connection: Party.Connection, error: Error) {
    const subRoom = await this.getSubRoom()
    await awaitReturn(subRoom["onError"]?.(connection, error));
  }

  /**
   * @method onRequest
   * @async
   * @param {Party.Request} req - The HTTP request to handle
   * @description Handles HTTP requests, either directly from clients or forwarded by shards
   * @returns {Promise<Response>} The response to return to the client
   */
  async onRequest(req: Party.Request) {
    // Check if the request is coming from a shard
    const isFromShard = req.headers.has('x-forwarded-by-shard');
    const shardId = req.headers.get('x-shard-id');
    
    // Create a response with proper CORS configuration
    const res = new ServerResponse([
      createCorsInterceptor()
    ]);

    if (req.method === 'OPTIONS') {
      // For OPTIONS requests, just return a 200 OK with CORS headers
      return res.status(200).send({});
    }

    if (isFromShard) {
      if (!this.isAuthorizedShardRequest(req)) {
        return res.unauthorized('Invalid shard credentials');
      }
      return this.handleShardRequest(req, res, shardId);
    }

    // Handle regular client request
    return this.handleDirectRequest(req, res);
  }


  /**
   * @method handleSessionRestore
   * @private
   * @async
   * @param {Party.Request} req - The HTTP request for session restore
   * @param {ServerResponse} res - The response object
   * @description Handles session restoration from transfer data, creates session from privateId
   * @returns {Promise<Response>} The response to return to the client
   */
  private async handleSessionRestore(req: Party.Request, res: ServerResponse): Promise<Response> {
    try {
      const transferData = await req.json() as {
        privateId: string;
        userSnapshot?: any;
        sessionState?: any;
        publicId: string;
      };
      const { privateId, userSnapshot, sessionState, publicId } = transferData;

      if (!privateId || !publicId) {
        return res.badRequest('Missing privateId or publicId in transfer data');
      }

      const subRoom = await this.getSubRoom();
      if (!subRoom) {
        return res.serverError('Room not available');
      }
      const shouldPersistState = subRoom["persistState"] !== false;
      let restoredUserSnapshot: any;

      // Create session from privateId
      await this.saveSession(privateId, {
        publicId,
        state: sessionState,
        created: Date.now(),
        connected: false // Will be set to true when user connects
      });

      // If userSnapshot exists, restore user data
      if (userSnapshot) {
        const signal = this.getUsersProperty(subRoom);
        const usersPropName = this.getUsersPropName(subRoom);
        
        if (signal && usersPropName) {
          const { classType } = signal.options;
          
          // Create new user instance
          const user = this.createUserFromClassType(classType);

          const hydratedSnapshot =
            (await awaitReturn(
              subRoom["onSessionRestore"]?.({
                userSnapshot,
                user,
                publicId,
                privateId,
                sessionState,
                room: this.room,
              })
            )) ?? userSnapshot;
          
          // Add user to signal before loading to avoid syncing non-serializable instances
          signal()[publicId] = user;

          // Load user data from snapshot
          load(user, hydratedSnapshot, true);
          restoredUserSnapshot = createStatesSnapshotDeep(user);
          
          // Save user snapshot to storage
          if (shouldPersistState) {
            await this.saveStatePath(`${usersPropName}.${publicId}`, restoredUserSnapshot);
          }
        }
      }

      // Generate transfer token for the client to use when connecting
      const transferToken = generateShortUUID();
      await this.room.storage.put(this.transferKey(transferToken), {
        privateId,
        publicId,
        restored: true,
        ...(shouldPersistState || restoredUserSnapshot === undefined
          ? {}
          : { userSnapshot: restoredUserSnapshot }),
        created: Date.now(),
      });

      return res.success({ transferToken });
    } catch (error) {
      console.error('Error restoring session:', error);
      return res.serverError('Failed to restore session');
    }
  }

  /**
   * @method handleDirectRequest
   * @private
   * @async
   * @param {Party.Request} req - The HTTP request received directly from a client
   * @description Processes requests received directly from clients
   * @returns {Promise<Response>} The response to return to the client
   */
  private async handleDirectRequest(req: Party.Request, res: ServerResponse): Promise<Response> {
    const subRoom = await this.getSubRoom();

    if (!subRoom) {
      return res.notFound();
    }

    const url = new URL(req.url);
    if (url.pathname.endsWith('/session-transfer') && req.method === 'POST') {
      return this.handleSessionRestore(req, res);
    }

    // First try to match using the registered @Request handlers
    const response = await this.tryMatchRequestHandler(req, res, subRoom);
    if (response) {
      return response;
    }

    // Fall back to the legacy onRequest method if no handler matched
    const legacyResponse = await awaitReturn(subRoom["onRequest"]?.(req, res));
    if (!legacyResponse) {
      return res.notFound();
    }
    if (legacyResponse instanceof Response) {
      return legacyResponse;
    }
    return res.success(legacyResponse);
  }

  /**
   * @method tryMatchRequestHandler
   * @private
   * @async
   * @param {Party.Request} req - The HTTP request to handle
   * @param {Object} subRoom - The room instance
   * @description Attempts to match the request to a registered @Request handler
   * @returns {Promise<Response | null>} The response or null if no handler matched
   */
  private async tryMatchRequestHandler(req: Party.Request, res: ServerResponse, subRoom: any): Promise<Response | null> {
    const requestHandlers = subRoom.constructor["_requestMetadata"];
    if (!requestHandlers) {
      return null;
    }

    const url = new URL(req.url);
    const method = req.method;
    let pathname = url.pathname;

    pathname = '/' + pathname.split('/').slice(4).join('/');

    // Check each registered handler
    for (const [routeKey, handler] of requestHandlers.entries()) {
      const firstColonIndex = routeKey.indexOf(':');
      const handlerMethod = routeKey.substring(0, firstColonIndex);
      const handlerPath = routeKey.substring(firstColonIndex + 1);

      // Check if method matches
      if (handlerMethod !== method) {
        continue;
      }

      // Simple path matching (could be enhanced with path params)
      if (this.pathMatches(pathname, handlerPath)) {
        // Extract path params if any
        const params = this.extractPathParams(pathname, handlerPath);
        // Check request guards if they exist
        const guards = subRoom.constructor['_actionGuards']?.get(handler.key) || [];
        for (const guard of guards) {
          const isAuthorized = await guard(null, req, this.room);
          if (isAuthorized instanceof Response) {
            return isAuthorized;
          }
          if (!isAuthorized) {
            return res.notPermitted();
          }
        }

        // Validate request body if needed
        let bodyData = null;
        if (handler.bodyValidation && ['POST', 'PUT', 'PATCH'].includes(method)) {
          try {
            const contentType = req.headers.get('content-type') || '';
            if (contentType.includes('application/json')) {
              const body = await req.json();
              const validation = handler.bodyValidation.safeParse(body);
              if (!validation.success) {
                return res.badRequest("Invalid request body", {
                  details: validationErrorDetails(validation.error)
                });
              }
              bodyData = validation.data;
            }
          } catch (error) {
            return res.badRequest("Failed to parse request body");
          }
        }

        // Execute the handler method
        try {
          req['data'] = bodyData;
          req['params'] = params;
          const result = await awaitReturn(
            subRoom[handler.key](req, res)
          );

          if (result instanceof Response) {
            return result;
          }

          return res.success(result);
        } catch (error) {
          console.error('Error executing request handler:', error);
          return res.serverError();
        }
      }
    }

    return null;
  }

  /**
   * @method pathMatches
   * @private
   * @param {string} requestPath - The path from the request
   * @param {string} handlerPath - The path pattern from the handler
   * @description Checks if a request path matches a handler path pattern
   * @returns {boolean} True if the paths match
   */
  private pathMatches(requestPath: string, handlerPath: string): boolean {
    return handlerPathRegex(handlerPath).test(requestPath);
  }

  /**
   * @method extractPathParams
   * @private
   * @param {string} requestPath - The path from the request
   * @param {string} handlerPath - The path pattern from the handler
   * @description Extracts path parameters from the request path based on the handler pattern
   * @returns {Object} An object containing the path parameters
   */
  private extractPathParams(requestPath: string, handlerPath: string): Record<string, string> {
    const params: Record<string, string> = {};

    // Extract parameter names from handler path
    const paramNames: string[] = [];
    handlerPath.split('/').forEach(segment => {
      if (segment.startsWith(':')) {
        paramNames.push(segment.substring(1));
      }
    });

    // Extract parameter values from request path
    const matches = requestPath.match(handlerPathRegex(handlerPath));

    if (matches && matches.length > 1) {
      // Skip the first match (the full string)
      for (let i = 0; i < paramNames.length; i++) {
        params[paramNames[i]] = matches[i + 1];
      }
    }

    return params;
  }

  /**
   * @method handleShardRequest
   * @private
   * @async
   * @param {Party.Request} req - The HTTP request forwarded by a shard
   * @param {string | null} shardId - The ID of the shard that forwarded the request
   * @description Processes requests forwarded by shards, preserving client context
   * @returns {Promise<Response>} The response to return to the shard (which will forward it to the client)
   */
  private async handleShardRequest(req: Party.Request, res: ServerResponse, shardId: string | null): Promise<Response> {
    const subRoom = await this.getSubRoom();

    if (!subRoom) {
      return res.notFound();
    }

    // Create a context that preserves original client information
    const originalClientIp = req.headers.get('x-original-client-ip');
    const enhancedReq = this.createEnhancedRequest(req, originalClientIp);
    
    try {
      // First try to match using the registered @Request handlers
      const response = await this.tryMatchRequestHandler(enhancedReq, res, subRoom);
      if (response) {
        return response;
      }

      // Fall back to the legacy onRequest handler
      const legacyResponse = await awaitReturn(subRoom["onRequest"]?.(enhancedReq, res));

      if (!legacyResponse) {
        return res.notFound();
      }

      if (legacyResponse instanceof Response) {
        return legacyResponse;
      }

      return res.success(legacyResponse);
    } catch (error) {
      console.error(`Error processing request from shard ${shardId}:`, error);
      return res.serverError();
    }
  }

  /**
   * @method createEnhancedRequest
   * @private
   * @param {Party.Request} originalReq - The original request received from the shard
   * @param {string | null} originalClientIp - The original client IP, if available
   * @description Creates an enhanced request object that preserves the original client context
   * @returns {Party.Request} The enhanced request object
   */
  private createEnhancedRequest(originalReq: Party.Request, originalClientIp: string | null): Party.Request {
    // Clone the original request to avoid mutating it
    const clonedReq = originalReq.clone();

    // Add a custom property to the request to indicate it came via a shard
    (clonedReq as any).viaShard = true;

    // If we have the original client IP, we can use it for things like rate limiting or geolocation
    if (originalClientIp) {
      (clonedReq as any).originalClientIp = originalClientIp;
    }

    return clonedReq;
  }
}
