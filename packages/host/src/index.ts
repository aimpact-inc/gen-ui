import { readFileSync } from "node:fs";
import { initWasmFromModule } from "./wasm-runtime.ts";

declare const __GEN_UI_WASM_REL_PATH__: string | undefined;

const wasmRelPath =
  typeof __GEN_UI_WASM_REL_PATH__ === "string"
    ? __GEN_UI_WASM_REL_PATH__
    : "../wasm/gen_ui_wasm_bg.wasm";
const wasmBytes = readFileSync(new URL(wasmRelPath, import.meta.url));
initWasmFromModule(new WebAssembly.Module(wasmBytes));

export * from "./api.ts";
