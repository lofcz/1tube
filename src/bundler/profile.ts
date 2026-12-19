/**
 * A `BundleProfile` describes how a given backend wants its edge functions
 * bundled. It is the seam that keeps the bundler core (`src/bundler/core.ts`)
 * target-agnostic: the core orchestrates `Bun.build` + the compat plugin and
 * injects a banner/footer, but every backend-specific decision — which runtime
 * globals to shim, which conditions/platform to resolve under, which
 * specifiers to keep external — lives in a profile owned by that backend.
 *
 * Backends own their profile:
 *   - workerd → `src/backends/workerd/bundle-profile.ts` (`WORKERD_PROFILE`)
 *   - vercel  → `src/backends/vercel/bundle-profile.ts`  (`VERCEL_PROFILE`)
 *
 * The core never imports a backend; callers pass the profile in. This is what
 * lets the workerd backend stay ignorant of Vercel (and vice-versa) instead of
 * branching on a target inside shared bundler code.
 */

export interface BundleProfile {
  /** Stable identifier used in diagnostics/error messages, e.g. `"workerd"`. */
  readonly id: string;
  /**
   * The bundler's `target`. `"browser"` for workerd (a bare V8 isolate with no
   * Node host), `"node"` for Vercel Node Functions (the real Node runtime
   * provides the builtins). Under `"browser"` a package's `browser` field
   * replaces the files it names.
   */
  readonly platform: "node" | "browser";
  /**
   * Conditions for package export resolution. workerd prefers the leaner
   * `worker`/`browser` builds; Vercel resolves the `node` build.
   */
  readonly conditions: readonly string[];
  /**
   * The `package.json` fields that name the entry file of a package without
   * `exports`, in order of preference. Usually `["module", "main"]`.
   */
  readonly mainFields: readonly string[];
  /**
   * Whether a function can start a worker thread from a file of its bundle.
   * Node can. A workerd isolate has no threads, so a worker reference
   * (`./x.ts?worker&url`) fails the build of a profile that says false.
   */
  readonly workerThreads: boolean;
  /**
   * JS banner injected at the top of every bundle — runs before the user
   * entrypoint import so runtime shims (`Deno.env`, `Deno.serve`, …) are in
   * place before any top-level user code executes.
   */
  readonly banner: string;
  /**
   * JS footer injected at the bottom of every bundle — exports the backend's
   * runtime entry handler that dispatches into whatever the user registered.
   */
  readonly footer: string;
  /**
   * Bare specifiers to keep external. The bundler applies them before any
   * plugin resolves, so these are short-circuited before resolution — used for
   * optional native deps a library `require()`s behind a try/catch.
   */
  readonly external?: readonly string[];
  /**
   * Free identifiers replaced when bundling. The Node target gives CommonJS
   * packages their `__filename` and `__dirname` this way: every output is an
   * ES module, which has neither.
   */
  readonly define?: Readonly<Record<string, string>>;
  /**
   * Bundler plugins registered BEFORE the compat plugin, so they win for the
   * specifiers they claim (e.g. externalising Node builtins for the Node
   * target). Most profiles need none.
   */
  readonly resolverPlugins?: readonly Bun.BunPlugin[];
  /**
   * Source written at the top of EVERY emitted output file: entry modules AND
   * code-split chunks. Unlike {@link banner}, which belongs to a function's
   * entry module, this reaches the chunks too — for a declaration that code
   * in any of them may rely on.
   */
  readonly outputPreamble?: string;
}
