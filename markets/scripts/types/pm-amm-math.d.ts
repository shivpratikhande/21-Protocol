/**
 * Types for `@pm-amm/sdk/math`, imported by the app's play-money pools
 * (../app/src/game/pools.ts) that the agent rooms reuse. This package resolves
 * modules the "Node" (pre-exports) way, which cannot see the SDK's subpath
 * export; at runtime tsx/node resolve it normally.
 */
declare module "@pm-amm/sdk/math" {
  export * from "@pm-amm/sdk/dist/math";
}
