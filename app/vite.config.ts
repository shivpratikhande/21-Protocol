import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  resolve: {
    // The betting layer is compiled from source, straight out of ../markets ...
    alias: { "@agent-arena/markets": fileURLToPath(new URL("../markets/src/index.ts", import.meta.url)) },
    // ... and must share this app's single copy of the Solana libraries.
    dedupe: ["@solana/web3.js", "@anchor-lang/core", "@solana/spl-token", "@pm-amm/sdk", "@noble/hashes"],
  },
  server: { port: 5173, strictPort: true, fs: { allow: [".."] } },
});
