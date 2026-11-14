type FileSystem = {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  stat(path: string): Promise<{ isDirectory(): boolean }>;
};

export function createNitroWorkScope(fs: FileSystem) {
  const directories = new Map<string, Promise<unknown>>();

  function forget(path: string, operation: Promise<unknown>): void {
    if (directories.get(path) === operation) directories.delete(path);
  }

  async function mkdir(path: string): Promise<void> {
    const previous = directories.get(path);
    if (previous && await previous.then(() => true, () => false)
      && await fs.stat(path).then(stat => stat.isDirectory(), () => false)) return;
    const operation = fs.mkdir(path, { recursive: true });
    directories.set(path, operation);
    try {
      await operation;
    } catch (error) {
      forget(path, operation);
      throw error;
    }
  }

  return { mkdir };
}
