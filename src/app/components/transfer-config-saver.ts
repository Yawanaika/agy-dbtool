/**
 * 项目绑定的防抖配置保存器（D7）：
 * 创建保存任务时即固化 projectPath，项目切换或组件卸载时把未落盘的旧项目改动
 * 冲刷回原项目（或显式取消），绝不把项目 A 的配置误写到项目 B。
 */
export interface ProjectConfigSaver<T> {
  schedule(projectPath: string, payload: T, debounceMs: number): void;
  flush(): void;
  cancel(): void;
}

export function createProjectConfigSaver<T>(
  saveFn: (projectPath: string, payload: T) => void,
): ProjectConfigSaver<T> {
  let pending: {
    projectPath: string;
    payload: T;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  const flush = (): void => {
    if (pending === null) return;
    const item = pending;
    pending = null;
    clearTimeout(item.timer);
    saveFn(item.projectPath, item.payload);
  };

  const cancel = (): void => {
    if (pending === null) return;
    clearTimeout(pending.timer);
    pending = null;
  };

  const schedule = (projectPath: string, payload: T, debounceMs: number): void => {
    if (pending !== null) {
      if (pending.projectPath !== projectPath) {
        // 项目已切换：先把上一项目的待保存改动落盘到它自己的项目键，绝不串写
        flush();
      } else {
        clearTimeout(pending.timer);
        pending = null;
      }
    }
    if (debounceMs > 0) {
      const targetProject = projectPath;
      const snapshot = payload;
      const timer = setTimeout(() => {
        if (pending?.timer === timer) {
          pending = null;
        }
        saveFn(targetProject, snapshot);
      }, debounceMs);
      pending = { projectPath: targetProject, payload: snapshot, timer };
    } else {
      saveFn(projectPath, payload);
    }
  };

  return { schedule, flush, cancel };
}
