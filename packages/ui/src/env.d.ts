declare module "*.css";
declare module "*?worker" {
  const WorkerFactory: new () => Worker;
  export default WorkerFactory;
}
/** Vite's import.meta.glob (the UI harness); the package typechecks without vite/client types. */
interface ImportMeta {
  glob(pattern: string, options?: { query?: string; import?: string; eager?: boolean }): Record<string, unknown>;
}
