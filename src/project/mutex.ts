/**
 * 本文件提供按项目键串行执行任务的 FIFO 互斥锁。
 *
 * 同一个项目可能被多个飞书 scope 或多个角色同时触发；项目目录下的
 * 文件写入不能依赖聊天 scope 的锁来保护，因此这里单独维护项目级队列。
 * 不同项目使用不同锁键，可以继续并行运行而不会互相阻塞。
 */

interface ProjectMutexWaiter {
  /** 当前等待者获得锁后的回调。 */
  resolve: (release: () => void) => void;
}

interface ProjectMutexState {
  /** 当前锁是否已经被占用。 */
  held: boolean;
  /** 等待该项目锁的 FIFO 队列。 */
  waiters: ProjectMutexWaiter[];
}

/** 按项目 ID 提供可释放、先进先出的异步互斥锁。 */
export class ProjectMutex {
  /** 每个项目键对应的锁状态。 */
  private readonly states = new Map<string, ProjectMutexState>();

  /**
   * 获取项目锁；已有任务完成后按提交顺序唤醒等待者。
   *
   * @param projectId 项目稳定 ID。
   * @returns 幂等的释放函数。
   */
  acquire(projectId: string): Promise<() => void> {
    const state = this.states.get(projectId) ?? { held: false, waiters: [] };
    this.states.set(projectId, state);
    if (!state.held && state.waiters.length === 0) {
      state.held = true;
      return Promise.resolve(this.createRelease(projectId, state));
    }
    return new Promise<() => void>((resolve) => {
      state.waiters.push({ resolve });
    });
  }

  /**
   * 创建锁释放函数；释放后优先交付给队首等待者。
   *
   * @param projectId 项目稳定 ID。
   * @param state 释放时对应的锁状态。
   * @returns 幂等的释放函数。
   */
  private createRelease(projectId: string, state: ProjectMutexState): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = state.waiters.shift();
      if (next) {
        next.resolve(this.createRelease(projectId, state));
        return;
      }
      state.held = false;
      if (!state.held && state.waiters.length === 0) this.states.delete(projectId);
    };
  }
}

