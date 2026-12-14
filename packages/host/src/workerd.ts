// Static `.wasm` module import for Cloudflare Workers / workerd (no dynamic Wasm compilation,
// zero `node:*` imports).
// @ts-expect-error Cloudflare workerd static WebAssembly module import.
import wasmModule from "../wasm/gen_ui_wasm_bg.wasm";
import { initWasmFromModule } from "./wasm-runtime.ts";

initWasmFromModule(wasmModule);

export * from "./api.ts";
