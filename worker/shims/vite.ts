// Vite middleware is never used in the Worker build.

export async function createServer(): Promise<never> {
  throw new Error('Vite dev server is not available in the Worker build.');
}

const vite = { createServer };
export default vite;
