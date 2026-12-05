// Entry cutoff + exit, on a live "6m L60" round: buy, exit the whole slip while entries are open,
// then wait for the cutoff (the market's end_ts) and check the pm-AMM rejects a buy.
const fs=require("fs");process.chdir(require("path").join(__dirname,".."));
const {Connection,Keypair,PublicKey}=require("@solana/web3.js");
const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient,decodeName}=require("@pm-amm/sdk");
const {getAssociatedTokenAddressSync}=require("@solana/spl-token");
const PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"), USDC=new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const KEEPER="FrV3QZYeCZMLCrBLRAH5y9JM2fy29jx5VZ9nX8a3ZtX5";
const conn=new Connection("https://api.devnet.solana.com","confirmed");
const me=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("secrets/devnet-tester.json"))));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  const c=PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(me),{commitment:"confirmed"}),PROGRAM_ID,USDC);
  const H=await import("../pmhelpers.mjs");
  const bal=async()=>Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC,me.publicKey))).value.amount)/1e6;
  let mk;
  for(let i=0;i<60&&!mk;i++){
    const all=await c.program.account.market.all([{memcmp:{offset:8,bytes:KEEPER}}]);
    const now=Math.floor(Date.now()/1000);
    mk=all.find(x=>!x.account.resolved&&/ L60$/.test(decodeName(x.account.name))&&decodeName(x.account.name).startsWith("Flinch BTC")&&x.account.endTs.toNumber()>now+30);
    if(!mk){console.log("waiting for a 6m L60 BTC round…");await sleep(20000);}
  }
  if(!mk) throw new Error("no L60 round");
  const name=decodeName(mk.account.name), close=mk.account.endTs.toNumber();
  console.log("round",name,mk.publicKey.toBase58(),"start",mk.account.startTs.toNumber(),"close",close,"settle",close+60);
  const b0=await bal();
  let m=await c.fetchMarket(mk.publicKey);
  const q=H.quoteSwap(m,"usdcToYes",10e6);
  console.log("buy 10 flinch tx",await c.send.swap(mk.publicKey,"usdcToYes",10e6,H.minOutput(q,200)));
  const yes=Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(c.yesMint(mk.publicKey),me.publicKey))).value.amount);
  m=await c.fetchMarket(mk.publicKey);
  const q2=H.quoteSwap(m,"yesToUsdc",yes);
  console.log("EXIT",yes/1e6,"shares, quote",q2.out/1e6,"tx",await c.send.swap(mk.publicKey,"yesToUsdc",yes,H.minOutput(q2,200)));
  console.log("mUSDC change from buy+exit",((await bal())-b0).toFixed(4));
  const wait=close-Math.floor(Date.now()/1000)+4;
  console.log("waiting",wait,"s for the entry cutoff");
  await sleep(Math.max(0,wait)*1000);
  try{
    const sig=await c.send.swap(mk.publicKey,"usdcToYes",2e6,0);
    console.log("UNEXPECTED: buy after cutoff went through",sig);process.exit(2);
  }catch(e){
    const msg=String(e.message||e)+(e.logs?e.logs.join("\n"):"");
    console.log("buy after cutoff rejected:",/MarketExpired|expired/i.test(msg)?"MarketExpired ✓":msg.slice(0,300));
  }
})().catch(e=>{console.error("ERR",e.message||e);if(e.logs)console.error(e.logs.slice(-6));process.exit(1)});
