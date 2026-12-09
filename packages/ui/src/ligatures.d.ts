// @xterm/addon-ligatures names a CommonJS main it does not ship; TerminalPane
// imports its ES module by path, typed as the package.
declare module "@xterm/addon-ligatures/lib/addon-ligatures.mjs" {
  export { LigaturesAddon } from "@xterm/addon-ligatures";
}
