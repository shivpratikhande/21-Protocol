/**
 * @solana/web3.js, Anchor and spl-token expect Node's Buffer as a global.
 * Imported first by the live-table code, before any of them load.
 */
import { Buffer } from "buffer";

const scope = globalThis as { Buffer?: typeof Buffer };
scope.Buffer ??= Buffer;
