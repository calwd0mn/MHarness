import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { OwnershipConflictError } from "@mharness/session/server";

/** 持有跨进程数据库实例锁的资源；调用方必须在使用结束后释放。 */
export interface InstanceOwnership {
  /** 释放实例锁；关闭失败时可重试，成功后重复调用无操作。 */
  release(): Promise<void>;
}

/** 实例锁已取得但释放未确认，持有者须继续尝试释放。 */
export class InstanceOwnershipCleanupError extends Error {
  constructor(cause: unknown, readonly ownership: InstanceOwnership) {
    super("取得实例锁失败，锁清理待确认", { cause });
    this.name = "InstanceOwnershipCleanupError";
  }
}

async function canonicalDatabasePath(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
    try {
      await lstat(absolute);
    } catch (statError) {
      if (!(statError instanceof Error && "code" in statError && statError.code === "ENOENT")) {
        throw statError;
      }
      return join(await realpath(dirname(absolute)), basename(absolute));
    }
    throw error;
  }
}

/**
 * 按数据库规范路径取得单实例跨进程锁（`<canonical>.locks/instance.sqlite`）。
 * 同一数据库文件仅允许一个可写后端实例在线；不创建任何每会话锁文件。
 */
export async function acquireInstanceOwnership(databasePath: string): Promise<InstanceOwnership> {
  const canonical = await canonicalDatabasePath(databasePath);
  const lockDir = `${canonical}.locks`;
  await mkdir(lockDir, { recursive: true });
  const db = new DatabaseSync(join(lockDir, "instance.sqlite"));
  let released = false;

  const ownership: InstanceOwnership = {
    async release() {
      if (released) return;
      try {
        db.close();
      } catch (error) {
        if (db.isOpen) throw error;
      }
      released = true;
    },
  };

  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
  } catch (error) {
    const acquired = db.isTransaction;
    try {
      await ownership.release();
    } catch (closeError) {
      if (acquired) {
        throw new InstanceOwnershipCleanupError(error, ownership);
      }
      throw closeError;
    }
    if (error instanceof Error && "errcode" in error && typeof error.errcode === "number" && (error.errcode & 0xff) === 5) {
      throw new OwnershipConflictError("instance");
    }
    throw error;
  }

  return ownership;
}
