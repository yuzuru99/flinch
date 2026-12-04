import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;

import { StrictMode, useMemo, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { ConnectionProvider as CP, WalletProvider as WP } from "@solana/wallet-adapter-react";
import { WalletModalProvider as WMP } from "@solana/wallet-adapter-react-ui";

// wallet-adapter ships types built against a different @types/react major; the runtime is identical.
type Any = ComponentType<{ children?: ReactNode; [k: string]: unknown }>;
const ConnectionProvider = CP as unknown as Any;
const WalletProvider = WP as unknown as Any;
const WalletModalProvider = WMP as unknown as Any;
import "@solana/wallet-adapter-react-ui/styles.css";
import "./index.css";
import App from "./App";
import { RPC_URL } from "./config";

function Root() {
  // Phantom, Solflare, Backpack… register themselves through the Wallet Standard.
  const wallets = useMemo(() => [], []);
  return (
    <ConnectionProvider endpoint={RPC_URL} config={{ commitment: "confirmed" }}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <App />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
