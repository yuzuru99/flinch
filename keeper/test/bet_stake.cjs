// Stake on the next round of a bet-mode keeper (KEEPER=<authority>), both sides from one wallet, trade the
// launched round, then claim after settlement. Wallet: STAKER keypair file (default devnet-keeper.json).
const fs=require("fs");process.chdir(require("path").join(__dirname,".."));
const {Connection,Keypair,PublicKey}=require("@solana/web3.js");
const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient,decodeName}=require("@pm-amm/sdk");
const {getAssociatedTokenAddressSync}=require("@solana/spl-token");
const PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"), USDC=new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const conn=new Connection("https://api.devnet.solana.com","confirmed");
const me=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.STAKER||"secrets/devnet-keeper.json"))));
const AUTH=new PublicKey(process.env.KEEPER);
const sleep=ms=>new Promise(r=>setTimeout(r,ms)), nowS=()=>Math.floor(Date.now()/1000);
const R=async(fn)=>{for(let i=0;;i++){try{return await fn()}catch(e){if(i>6||!String(e.message||e).includes("429"))throw e;await sleep(2000*(i+1))}}};
const usdc=async()=>Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC,me.publicKey))).value.amount)/1e6;
(async()=>{
  const c=PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(me),{commitment:"confirmed"}),PROGRAM_ID,USDC);
  const H=await import("../pmhelpers.mjs");
  let bv;
  for(let i=0;i<40&&!bv;i++){
    const all=await R(()=>c.program.account.betVault.all([{memcmp:{offset:8,bytes:AUTH.toBase58()}}]));
    const open=all.filter(x=>process.env.VAULT?x.publicKey.toBase58()===process.env.VAULT:(!x.account.launched&&x.account.commitEndTs.toNumber()>nowS()+15)).sort((a,b)=>b.account.commitEndTs-a.account.commitEndTs)[0];
    if(open) bv=open; else { console.log("waiting for an open bet vault…"); await sleep(10000); }
  }
  if(!bv) throw new Error("no open vault");
  console.log("vault",bv.publicKey.toBase58(),decodeName(bv.account.name),"staking ends in",bv.account.commitEndTs.toNumber()-nowS(),"s");
  const u0=await usdc();
  if(!process.env.VAULT){
    console.log("stake 5 Flinch",await c.send.betCommit(bv.publicKey,"yes",5));
    console.log("stake 3 Freeze",await c.send.betCommit(bv.publicKey,"no",3));
  }
  let v;
  for(;;){ v=await R(()=>c.fetchBetVault(bv.publicKey)); if(v.launched) break; await sleep(5000); }
  const market=v.market; let m=await R(()=>c.fetchMarket(market));
  console.log("launched",market.toBase58(),"price",H.marketState(m).price.toFixed(3),"end-start",m.endTs.toNumber()-m.startTs.toNumber());
  const q=H.quoteSwap(m,"usdcToNo",2e6); console.log("trade buy 2 Freeze",await c.send.swap(market,"usdcToNo",2e6,H.minOutput(q,300)));
  for(;;){ v=await R(()=>c.fetchBetVault(bv.publicKey)); if(v.settled) break; await sleep(10000); }
  console.log("settled, winning side",v.winningSide===1?"Flinch":"Freeze","payout pool",v.payoutPool.toNumber()/1e6);
  try{console.log("claimBet",await c.send.claimBet(bv.publicKey))}catch(e){console.log("claimBet:",(e.message||"").slice(0,100))}
  try{console.log("claimWinnings",await c.send.claimWinnings(market))}catch(e){console.log("claimWinnings:",(e.message||"").slice(0,100))}
  console.log("net",((await usdc())-u0).toFixed(4));
})().catch(e=>{console.error("ERR",e.message||e);if(e.logs)console.error(e.logs.slice(-6));process.exit(1)});
