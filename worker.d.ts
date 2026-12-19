/**
 * Types of worker references (docs/worker-threads.md). A project that uses
 * them names this file once:
 *
 *     /// <reference types="1tube/worker" />
 */
declare module "*?worker&url" {
  /** The URL of a file a worker thread starts from, which loads the module the import names. */
  const url: string;
  export default url;
}
