// Checks PM.tradeToPrice on devnet: move a live pool to a target price with the tester wallet.
const fs=require("fs"),path=require("path");process.chdir(path.join(__dirname,".."));
const {Connection,Keypair,PublicKey}=require("@solana/web3.js");const {AnchorProvider,Wallet}=require("@anchor-lang/core");const {PmAmmClient,decodeName}=require("@pm-amm/sdk");
const PM=require("../pmmath.cjs");
const conn=new Connection("https://api.devnet.solana.com","confirmed");
const me=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("secrets/devnet-tester.json"))));
const c=PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(me),{commitment:"confirmed"}),new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"));
(async()=>{const H=await import(path.resolve("pmhelpers.mjs"));
 const all=await c.program.account.market.all([{memcmp:{offset:8,bytes:"FrV3QZYeCZMLCrBLRAH5y9JM2fy29jx5VZ9nX8a3ZtX5"}}]);const now=Math.floor(Date.now()/1000);
 const m=all.filter(x=>!x.account.resolved&&x.account.endTs.toNumber()>now+60).sort((a,b)=>b.account.endTs-a.account.endTs)[0];
 if(!m){console.log("no live market");return}
 for(const target of [Number(process.argv[2]||0.35), Number(process.argv[3]||0.6)]){
  const acc=await c.fetchMarket(m.publicKey);const st=PM.state(acc,Math.floor(Date.now()/1000));const tr=PM.tradeToPrice(st,target);
  const q=H.quoteSwap(acc,tr.dir,tr.amount);const sig=await c.send.swap(m.publicKey,tr.dir,tr.amount,H.minOutput(q,300));
  const after=PM.state(await c.fetchMarket(m.publicKey),Math.floor(Date.now()/1000));
  console.log(decodeName(acc.name),"pool",st.price.toFixed(4),"target",target,tr.dir,(tr.amount/1e6).toFixed(3),"-> after",after.price.toFixed(4),sig.slice(0,10));}
})().catch(e=>{console.error("ERR",e.message);process.exit(1)});
