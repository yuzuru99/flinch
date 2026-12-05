import { PublicKey } from "@solana/web3.js";

export const CLUSTER = (import.meta.env.VITE_CLUSTER as string) || "devnet";
export const RPC_URL =
  (import.meta.env.VITE_RPC_URL as string) ||
  (CLUSTER === "mainnet" ? "https://api.mainnet-beta.solana.com" : "https://api.devnet.solana.com");
export const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
export const USDC_MINT = new PublicKey(
  (import.meta.env.VITE_USDC_MINT as string) ||
    (CLUSTER === "mainnet" ? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" : "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"),
);
export const KEEPER = new PublicKey((import.meta.env.VITE_KEEPER as string) || "FrV3QZYeCZMLCrBLRAH5y9JM2fy29jx5VZ9nX8a3ZtX5");
export const FAUCET = CLUSTER === "devnet" ? "https://pm-amm-devnet.vercel.app/api/faucet" : null;
export const ASSETS = ["BTC", "ETH", "SOL"] as const;
export type Asset = (typeof ASSETS)[number];
export const BINANCE: Record<Asset, string> = { BTC: "BTCUSDT", ETH: "ETHUSDT", SOL: "SOLUSDT" };
export const USDC_LABEL = CLUSTER === "devnet" ? "mUSDC" : "USDC";
export const explorerTx = (sig: string) =>
  `https://explorer.solana.com/tx/${sig}${CLUSTER === "devnet" ? "?cluster=devnet" : ""}`;
export const explorerAddr = (a: string) =>
  `https://explorer.solana.com/address/${a}${CLUSTER === "devnet" ? "?cluster=devnet" : ""}`;

/** Flinch's fee on stakes placed through this app, paid to the resolver key. */
export const APP_FEE_BPS = 100;
/** The resolver that launches and settles bets; also receives the launch deposit and the app fee. */
export const RESOLVER = KEEPER;
/** SOL the creator sends the resolver to launch the bet (market rent ~0.0278); returned if it never launches. */
export const LAUNCH_DEPOSIT_SOL = 0.03;
