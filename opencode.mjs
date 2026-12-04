// Re-exports only the plugin factory so OpenCode 1.x and Magpie never try to
// invoke non-plugin exports (such as _internal test helpers).
export { GrayAuthPlugin } from "./index.mjs"
