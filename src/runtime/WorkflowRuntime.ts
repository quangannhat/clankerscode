import { Layer } from "effect";
import { ClusterWorkflowEngine, SingleRunner, type ShardingConfig } from "effect/cluster";

/**
 * Persisted workflows in this one process. Runs, timers and cron jobs live in SQLite and resume
 * when the process starts again. Never run two processes on one database: runner storage is in
 * memory, so nothing would stop both from working on the same runs.
 */
export const workflowRuntimeLayer = (
  shardingConfig?: Partial<ShardingConfig.ShardingConfig["Service"]>,
) =>
  ClusterWorkflowEngine.layer.pipe(
    Layer.provideMerge(
      SingleRunner.layer({
        runnerStorage: "memory",
        shardingConfig: {
          // Interrupted activities run again on the next start, so don't hold up a restart.
          entityTerminationTimeout: "3 seconds",
          ...shardingConfig,
        },
      }),
    ),
  );
