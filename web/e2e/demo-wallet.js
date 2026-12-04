// Browser-side "Flinch Demo Wallet" for automated end-to-end tests and the demo recording.
// Registers through the Wallet Standard; signing is delegated to window.__flinchSign (exposed by
// Playwright from Node, where a throwaway devnet keypair lives). Never used in production.
(() => {
  const ADDR = window.__flinchDemoAddr;
  const PK = Uint8Array.from(window.__flinchDemoPk);
  const b64 = (u8) => btoa(String.fromCharCode(...u8));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const account = {
    address: ADDR,
    publicKey: PK,
    chains: ["solana:devnet"],
    features: ["solana:signTransaction", "solana:signMessage"],
  };
  const listeners = {};
  const wallet = {
    version: "1.0.0",
    name: "Flinch Demo Wallet",
    icon:
      "data:image/svg+xml;base64," +
      btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22"><rect width="22" height="22" rx="5" fill="#13202e"/><path d="M2 11h4l2-5 3 10 3-8 2 3h4" fill="none" stroke="#ff7a52" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'),
    chains: ["solana:devnet"],
    accounts: [],
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async () => {
          wallet.accounts = [account];
          (listeners.change || []).forEach((f) => f({ accounts: wallet.accounts }));
          return { accounts: wallet.accounts };
        },
      },
      "standard:disconnect": { version: "1.0.0", disconnect: async () => { wallet.accounts = []; } },
      "standard:events": {
        version: "1.0.0",
        on: (ev, f) => {
          (listeners[ev] = listeners[ev] || []).push(f);
          return () => { listeners[ev] = listeners[ev].filter((x) => x !== f); };
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async (...inputs) => {
          const out = [];
          for (const i of inputs) out.push({ signedTransaction: unb64(await window.__flinchSign(b64(i.transaction))) });
          return out;
        },
      },
      "solana:signMessage": {
        version: "1.0.0",
        signMessage: async () => { throw new Error("not supported in demo wallet"); },
      },
    },
  };
  const register = ({ register }) => register(wallet);
  try {
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
  } catch (e) { console.error(e); }
  window.addEventListener("wallet-standard:app-ready", ({ detail: api }) => register(api));
})();
