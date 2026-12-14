// Legacy QuickJS-only internal admission/profile/hostless exports retained strictly for
// `src/renderer/**`, `tests/renderer/**`, `tests/s0/nsh/**`, and `spike/host/**` until P6 (#66).
// The sole public `@aimpact-inc/gen-ui-host` entry is `packages/host/src/{index,workerd}.ts`
// backed by `crates/gen-ui-host` + `crates/gen-ui-wasm`.
export * from "./admission/index.ts";
export * from "./profile/index.ts";
export * from "./hostless.ts";
