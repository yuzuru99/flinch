// Read-only on mainnet with the same code path: program present, bet vaults filtered by resolver, a market decoded.
const {Connection,PublicKey,Keypair}=require("@solana/web3.js");const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient,decodeName}=require("@pm-amm/sdk");
const conn=new Connection(process.env.RPC_URL||"https://api.mainnet-beta.solana.com","confirmed");
const USDC=new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
(async()=>{
  const c=PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(Keypair.generate()),{}),PROGRAM_ID,USDC);
  const bvs=await c.program.account.betVault.all([{memcmp:{offset:40,bytes:Keypair.generate().publicKey.toBase58()}}]);
  console.log("bet vaults with a fresh resolver key:",bvs.length,"(query works)");
  const all=await c.program.account.betVault.all(); console.log("bet vaults on mainnet:",all.length, all.slice(0,2).map(x=>decodeName(x.account.name)));
  const mk=await c.program.account.market.all(); console.log("markets on mainnet:",mk.length, mk.slice(0,3).map(x=>decodeName(x.account.name)));
})().catch(e=>{console.error("ERR",String(e.message||e).slice(0,200));process.exit(1)});
