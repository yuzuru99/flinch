// End-to-end check of the trader path (same SDK calls the web app makes).
const fs=require("fs");process.chdir(require("path").join(__dirname,".."));
const {Connection,Keypair,PublicKey,SystemProgram,Transaction,sendAndConfirmTransaction}=require("@solana/web3.js");
const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient,decodeName}=require("@pm-amm/sdk");
const {getAssociatedTokenAddressSync}=require("@solana/spl-token");
const PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"), USDC=new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const conn=new Connection("https://api.devnet.solana.com","confirmed");
const load=f=>Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f))));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  const keeper=load("secrets/devnet-keeper.json");
  const TF="secrets/devnet-tester.json";
  if(!fs.existsSync(TF)) fs.writeFileSync(TF,JSON.stringify(Array.from(Keypair.generate().secretKey)),{mode:0o600});
  const me=load(TF);
  console.log("tester",me.publicKey.toBase58());
  if((await conn.getBalance(me.publicKey))<0.1e9){
    await sendAndConfirmTransaction(conn,new Transaction().add(SystemProgram.transfer({fromPubkey:keeper.publicKey,toPubkey:me.publicKey,lamports:0.3e9})),[keeper]);
    console.log("funded 0.3 SOL");
  }
  const bal=async()=>{try{return Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC,me.publicKey))).value.amount)/1e6}catch{return 0}};
  if(await bal()<50){const r=await fetch("https://pm-amm-devnet.vercel.app/api/faucet",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({wallet:me.publicKey.toBase58()})});const b=await r.json();console.log("faucet",r.status);if(b.signature)await conn.confirmTransaction(b.signature,"confirmed");}
  console.log("mUSDC",await bal());
  const c=PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(me),{commitment:"confirmed"}),PROGRAM_ID,USDC);
  const H=await import("./test/pmhelpers.mjs");
  const all=await c.program.account.market.all([{memcmp:{offset:8,bytes:keeper.publicKey.toBase58()}}]);
  const now=Math.floor(Date.now()/1000);
  const live=all.filter(x=>!x.account.resolved&&x.account.endTs.toNumber()>now+40&&decodeName(x.account.name).startsWith("Flinch BTC")).sort((a,b)=>b.account.endTs-a.account.endTs)[0];
  if(!live){console.log("no live BTC market with >40s left");return}
  console.log("market",decodeName(live.account.name),live.publicKey.toBase58(),"left",live.account.endTs.toNumber()-now,"s");
  let m=await c.fetchMarket(live.publicKey);
  console.log("p(flinch)",H.marketState(m).price.toFixed(4));
  const q=H.quoteSwap(m,"usdcToYes",10e6);
  console.log("quote 10 -> flinch shares",q.out/1e6,"fee",q.fee/1e6);
  const s1=await c.send.swap(live.publicKey,"usdcToYes",10e6,H.minOutput(q,150));
  console.log("buy tx",s1);
  m=await c.fetchMarket(live.publicKey);
  console.log("p(flinch) after",H.marketState(m).price.toFixed(4));
  const yes=Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(c.yesMint(live.publicKey),me.publicKey))).value.amount);
  console.log("holding flinch",yes/1e6);
  // sell a third back
  const q2=H.quoteSwap(m,"yesToUsdc",Math.floor(yes/3));
  const s2=await c.send.swap(live.publicKey,"yesToUsdc",Math.floor(yes/3),H.minOutput(q2,150));
  console.log("sell 1/3 tx",s2,"got",q2.out/1e6);
  // also buy freeze 5
  m=await c.fetchMarket(live.publicKey);
  const q3=H.quoteSwap(m,"usdcToNo",5e6);
  console.log("buy freeze tx",await c.send.swap(live.publicKey,"usdcToNo",5e6,H.minOutput(q3,150)));
  fs.writeFileSync("/tmp/e2e_market.txt",live.publicKey.toBase58());
  console.log("mUSDC now",await bal());
})().catch(e=>{console.error("ERR",e.message||e);if(e.logs)console.error(e.logs.slice(-6));process.exit(1)});
