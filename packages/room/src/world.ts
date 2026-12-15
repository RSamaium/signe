import { signal } from "@signe/reactive";
import { Room, Action, Guard, Request } from "./decorators";
import { sync, id, persist } from "@signe/sync";
import { z } from "zod";
import * as Party from "./types/party";
import { guardManageWorld } from "./world.guard";
import { response, validationErrorDetails } from "./utils";
import { RoomInterceptorPacket, RoomOnJoin } from "./interfaces";
import { ServerResponse } from "./request/response";

// Types definitions
type BalancingStrategy = 'round-robin' | 'least-connections' | 'random';
type ShardStatus = 'active' | 'maintenance' | 'draining';

const MAX_PLAYERS_PER_SHARD = 75;

// Schema validations
const RoomConfigSchema = z.object({
  name: z.string(),
  balancingStrategy: z.enum(['round-robin', 'least-connections', 'random']),
  public: z.boolean(),
  maxPlayersPerShard: z.number().int().positive(),
  minShards: z.number().int().min(0),
  maxShards: z.number().int().positive().optional(),
});

const RegisterShardSchema = z.object({
  shardId: z.string(),
  roomId: z.string(),
  worldId: z.string().optional(),
  url: z.string().url(),
  maxConnections: z.number().int().positive(),
});

const UpdateShardStatsSchema = z.object({
  shardId: z.string(),
  worldId: z.string().optional(),
  connections: z.number().int().min(0),
  status: z.enum(['active', 'maintenance', 'draining']).optional(),
});

const ScaleRoomSchema = z.object({
  roomId: z.string(),
  targetShardCount: z.number().int().positive(),
  shardTemplate: z.object({
    urlTemplate: z.string(),
    maxConnections: z.number().int().positive(),
  }).optional(),
});

// Model classes
class RoomConfig {
  @id() id: string;
  @sync() name = signal("");
  @sync() balancingStrategy = signal<BalancingStrategy>("round-robin");
  @sync() public = signal(true);
  @sync() maxPlayersPerShard = signal(MAX_PLAYERS_PER_SHARD);
  @sync() minShards = signal(1);
  @sync() maxShards = signal<number | undefined>(undefined);
}

class ShardInfo {
  @id() id: string;
  @sync() roomId = signal("");
  @sync() worldId = signal("");
  @sync() url = signal("");
  @sync({
    persist: false
  }) currentConnections = signal(0);
  @sync() maxConnections = signal(MAX_PLAYERS_PER_SHARD);
  @sync() status = signal<ShardStatus>("active");
  @sync() lastHeartbeat = signal(0);
}

// World room implementation
@Room({
  path: "world-{worldId}",
  maxUsers: 100, // Limit for admin connections
  throttleStorage: 2000, // Throttle storage updates (ms)
  throttleSync: 500, // Throttle sync updates (ms)
})
export class WorldRoom implements RoomInterceptorPacket, RoomOnJoin {
  // Synchronized state
  @sync(RoomConfig) rooms = signal<Record<string, RoomConfig>>({});
  @sync(ShardInfo) shards = signal<Record<string, ShardInfo>>({});

  // Only persisted state (not synced to clients)
  @persist() rrCounters = signal<Record<string, number>>({});

  // Configuration
  defaultShardUrlTemplate = signal("{shardId}");
  defaultMaxConnectionsPerShard = signal(MAX_PLAYERS_PER_SHARD);

  constructor(private room: Party.Room) {
    const { AUTH_JWT_SECRET, SHARD_SECRET } = this.room.env;
    if (!AUTH_JWT_SECRET) {
      throw new Error("AUTH_JWT_SECRET env variable is not set");
    }
    if (!SHARD_SECRET) {
      throw new Error("SHARD_SECRET env variable is not set");
    }
    this.scheduleInactiveShardCleanup();
  }

  async onJoin(user: any, conn: Party.Connection, ctx: Party.ConnectionContext) {
    const canConnect = await guardManageWorld(user, ctx.request, this.room);
    conn.setState({
      ...conn.state,
      isAdmin: canConnect
    })
  }

  interceptorPacket(_, obj: any, conn: Party.Connection) {
    if (!conn.state['isAdmin']) {
      return null;
    }
    return obj;
  }

  // Helper methods
  private getWorldId() {
    return this.room.id;
  }

  private scheduleInactiveShardCleanup() {
    const timeoutId = setTimeout(() => this.cleanupInactiveShards(), 60000);
    timeoutId?.unref?.();
  }

  private cleanupInactiveShards() {
    const now = Date.now();
    const timeout = 5 * 60 * 1000; // 5 minutes timeout
    const shardsValue = this.shards();

    let hasChanges = false;
    Object.values(shardsValue).forEach(shard => {
      if (now - shard.lastHeartbeat() > timeout) {
        delete this.shards()[shard.id];

        hasChanges = true;
      }
    });

    // Schedule next cleanup
    this.scheduleInactiveShardCleanup();
  }

  private removeShard(shardId: string) {
    delete this.shards()[shardId];
  }

  private shouldCompleteDrain(shard: ShardInfo) {
    return shard.status() === 'draining' && shard.currentConnections() === 0;
  }

  // Actions
  @Request({
    path: 'register-room',
    method: 'POST',
  })
  @Guard([guardManageWorld])
  async registerRoom(req: Party.Request, res?: ServerResponse) {
    const parseResult = RoomConfigSchema.safeParse(await req.json());
    if (!parseResult.success) {
      return res?.badRequest("Invalid room configuration", {
        details: validationErrorDetails(parseResult.error)
      });
    }

    const roomConfig = parseResult.data;
    if (roomConfig.maxShards !== undefined && roomConfig.minShards > roomConfig.maxShards) {
      return res?.badRequest("minShards cannot be greater than maxShards");
    }

    const roomId = roomConfig.name;

    if (!this.rooms()[roomId]) {
      const newRoom = new RoomConfig();
      newRoom.id = roomId;
      newRoom.name.set(roomConfig.name);
      newRoom.balancingStrategy.set(roomConfig.balancingStrategy);
      newRoom.public.set(roomConfig.public);
      newRoom.maxPlayersPerShard.set(roomConfig.maxPlayersPerShard);
      newRoom.minShards.set(roomConfig.minShards);
      newRoom.maxShards.set(roomConfig.maxShards);

      this.rooms()[roomId] = newRoom;

      // Ensure minimum shards are created
      if (roomConfig.minShards > 0) {
        for (let i = 0; i < roomConfig.minShards; i++) {
          await this.createShard(roomId);
        }
      }
    } else {
      // Update existing room
      const room = this.rooms()[roomId];
      room.balancingStrategy.set(roomConfig.balancingStrategy);
      room.public.set(roomConfig.public);
      room.maxPlayersPerShard.set(roomConfig.maxPlayersPerShard);
      room.minShards.set(roomConfig.minShards);
      room.maxShards.set(roomConfig.maxShards);
    }

    await this.ensureMinShards(roomId);
  }

  @Request({
    path: 'update-shard',
    method: 'POST',
  })
  @Guard([guardManageWorld])
  async updateShardStats(req: Party.Request, res: ServerResponse) {
    const parseResult = UpdateShardStatsSchema.safeParse(await req.json());
    if (!parseResult.success) {
      return res.badRequest("Invalid shard stats", {
        details: validationErrorDetails(parseResult.error)
      });
    }

    const body = parseResult.data;
    const { shardId, connections, status } = body;
    const shard = this.shards()[shardId];

    if (!shard) {
      return res.notFound(`Shard ${shardId} not found`);
    }

    if (body.worldId && body.worldId !== this.getWorldId()) {
      return res.badRequest(`Shard ${shardId} belongs to world ${body.worldId}, not ${this.getWorldId()}`);
    }

    shard.currentConnections.set(connections);
    if (status) {
      shard.status.set(status);
    }
    shard.lastHeartbeat.set(Date.now());

    if (this.shouldCompleteDrain(shard)) {
      this.removeShard(shard.id);
    }
  }

  @Request({
    path: 'scale-room',
    method: 'POST',
  })
  @Guard([guardManageWorld])
  async scaleRoom(req: Party.Request, res: ServerResponse) {
    const parseResult = ScaleRoomSchema.safeParse(await req.json());
    if (!parseResult.success) {
      return res.badRequest("Invalid scale room request", {
        details: validationErrorDetails(parseResult.error)
      });
    }

    const data = parseResult.data;
    const { targetShardCount, shardTemplate, roomId } = data;

    // Validate room exists
    const room = this.rooms()[roomId];
    if (!room) {
      return res.notFound(`Room ${roomId} does not exist`);
    }

    const roomShards = Object.values(this.shards())
      .filter(shard => shard.roomId() === roomId);

    const previousShardCount = roomShards.length;

    // Check max shards constraint
    if (room.maxShards() !== undefined && targetShardCount > room.maxShards()!) {
      return res.badRequest(`Cannot scale beyond maximum allowed shards (${room.maxShards()})`, {
        roomId,
        currentShardCount: previousShardCount
      });
    }

    // Handle scaling down
    if (targetShardCount < previousShardCount) {
      // Find drain candidates (prioritize already-draining or low-connection shards)
      const shardsToDrain = [...roomShards]
        .sort((a, b) => {
          // Prioritize draining status
          if (a.status() === 'draining' && b.status() !== 'draining') return -1;
          if (a.status() !== 'draining' && b.status() === 'draining') return 1;

          // Then by connection count (ascending)
          return a.currentConnections() - b.currentConnections();
        })
        .slice(0, previousShardCount - targetShardCount);

      // Complete empty drains immediately, otherwise stop routing new clients there.
      for (const shard of shardsToDrain) {
        shard.status.set('draining');
        if (this.shouldCompleteDrain(shard)) {
          this.removeShard(shard.id);
        }
      }

      return;
    }

    // Handle scaling up
    if (targetShardCount > previousShardCount) {
      const newShards = [];

      // Create new shards
      for (let i = 0; i < targetShardCount - previousShardCount; i++) {
        const newShard = await this.createShard(
          roomId,
          shardTemplate?.urlTemplate,
          shardTemplate?.maxConnections
        );

        if (newShard) {
          newShards.push(newShard);
        }
      }
    }
  }

  @Request({
    path: 'connect',
    method: 'POST',
  })
  async connect(req: Party.Request, res: ServerResponse) {
    try {
      // Extract request data
      let data: { roomId: string; autoCreate?: boolean };

      try {
        // Handle potential empty body or malformed JSON
        const body = await req.text();
        if (!body || body.trim() === '') {
          return res.badRequest("Request body is empty");
        }

        data = JSON.parse(body);
      } catch (parseError) {
        return res.badRequest("Invalid JSON in request body");
      }

      // Verify roomId is provided
      if (!data.roomId) {
        return res.badRequest("roomId parameter is required");
      }

      // Determine if auto-creation is enabled (default to true)
      const autoCreate = data.autoCreate !== undefined ? data.autoCreate : true;

      // Find optimal shard
      const result = await this.findOptimalShard(data.roomId, autoCreate);

      // Check for errors
      if ('error' in result) {
        return res.notFound(result.error);
      }

      // Return shard information to the client
      return res.success({
        success: true,
        shardId: result.shardId,
        url: result.url
      });
    } catch (error) {
      console.error('Error connecting to shard:', error);
      return res.serverError();
    }
  }

  private async findOptimalShard(
    roomId: string,
    autoCreate: boolean = true
  ): Promise<{ shardId: string; url: string } | { error: string }> {
    // Ensure room exists
    let room = this.rooms()[roomId];
    if (!room) {
      if (autoCreate) {
        const mockRequest = {
          json: async () => ({
            name: roomId,
            balancingStrategy: 'round-robin',
            public: true,
            maxPlayersPerShard: this.defaultMaxConnectionsPerShard(),
            minShards: 1,
            maxShards: undefined
          })
        } as Party.Request;

        await this.registerRoom(mockRequest);

        room = this.rooms()[roomId];

        if (!room) {
          return { error: `Failed to create room ${roomId}` };
        }
      } else {
        return { error: `Room ${roomId} does not exist` };
      }
    }

    // Get shards for this room
    const roomShards = Object.values(this.shards())
      .filter(shard => shard.roomId() === roomId);

    if (roomShards.length === 0) {
      if (autoCreate) {
        // Auto-create a shard
        const newShard = await this.createShard(roomId);
        if (newShard) {
          return {
            shardId: newShard.id,
            url: newShard.url()
          };
        } else {
          return { error: `Failed to create shard for room ${roomId}` };
        }
      } else {
        return { error: `No shards available for room ${roomId}` };
      }
    }

    // Get active shards with available capacity
    let activeShards = this.getAvailableShards(roomShards);

    if (activeShards.length === 0) {
      if (autoCreate && this.canCreateShard(room, roomShards.length)) {
        const newShard = await this.createShard(roomId);
        if (newShard) {
          return {
            shardId: newShard.id,
            url: newShard.url()
          };
        }
      }

      if (roomShards.some(shard => shard.status() === 'active')) {
        return { error: `No shard capacity available for room ${roomId}` };
      }

      return { error: `No active shards available for room ${roomId}` };
    }

    // Apply balancing strategy
    const balancingStrategy = room.balancingStrategy();
    let selectedShard: ShardInfo;

    switch (balancingStrategy) {
      case 'least-connections':
        // Choose shard with fewest connections
        selectedShard = activeShards.reduce(
          (min, shard) =>
            shard.currentConnections() < min.currentConnections() ? shard : min,
          activeShards[0]
        );
        break;

      case 'random':
        // Choose random shard
        selectedShard = activeShards[Math.floor(Math.random() * activeShards.length)];
        break;

      case 'round-robin':
      default:
        // Round-robin selection
        const counter = this.rrCounters()[roomId] || 0;
        const nextCounter = (counter + 1) % activeShards.length;
        this.rrCounters()[roomId] = nextCounter;

        selectedShard = activeShards[counter];
        break;
    }

    return {
      shardId: selectedShard.id,
      url: selectedShard.url()
    };
  }

  private getAvailableShards(shards: ShardInfo[]) {
    return shards.filter(shard =>
      shard
      && shard.status() === 'active'
      && shard.currentConnections() < shard.maxConnections()
    );
  }

  private canCreateShard(room: RoomConfig, currentShardCount: number) {
    return room.maxShards() === undefined || currentShardCount < room.maxShards()!;
  }

  // Private methods
  private async createShard(
    roomId: string,
    urlTemplate?: string,
    maxConnections?: number
  ): Promise<ShardInfo | null> {
    const room = this.rooms()[roomId];
    if (!room) {
      console.error(`Cannot create shard for non-existent room: ${roomId}`);
      return null;
    }

    // Generate shard ID
    const worldId = this.getWorldId();
    const shardId = `${roomId}:${worldId}:${Date.now()}-${Math.floor(Math.random() * 10000)}`;

    // Generate URL from template
    const template = urlTemplate || this.defaultShardUrlTemplate();
    const url = template.replace('{shardId}', shardId).replace('{roomId}', roomId);

    // Set max connections
    const max = maxConnections || room.maxPlayersPerShard();

    // Create the shard
    const newShard = new ShardInfo();
    newShard.id = shardId;
    newShard.roomId.set(roomId);
    newShard.worldId.set(worldId);
    newShard.url.set(url);
    newShard.maxConnections.set(max);
    newShard.currentConnections.set(0);
    newShard.status.set("active");
    newShard.lastHeartbeat.set(Date.now());

    // Update shards collection
    this.shards()[shardId] = newShard;
    return newShard;
  }

  private async ensureMinShards(roomId: string) {
    const room = this.rooms()[roomId];
    if (!room) {
      return;
    }

    const currentShardCount = Object.values(this.shards())
      .filter(shard => shard.roomId() === roomId)
      .length;
    const targetShardCount = room.minShards();

    if (currentShardCount >= targetShardCount) {
      return;
    }

    for (let i = currentShardCount; i < targetShardCount; i++) {
      await this.createShard(roomId);
    }
  }
}
