// Probe pm-AMM Bet Vault v2 on devnet: bets on both sides, launch at stake odds, a trader trades the
// launched market, resolve, settle, then winners claim pool x stake / winning_total.
const fs=require("fs");process.chdir(require("path").join(__dirname,".."));
const {Connection,Keypair,PublicKey}=require("@solana/web3.js");
const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient,decodeName}=require("@pm-amm/sdk");
const {getAssociatedTokenAddressSync}=require("@solana/spl-token");
const PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"), USDC=new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const conn=new Connection("https://api.devnet.solana.com","confirmed");
const load=f=>Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f))));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const cl=kp=>PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(kp),{commitment:"confirmed"}),PROGRAM_ID,USDC);
const usdc=async pk=>Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC,pk))).value.amount)/1e6;
const nowS=()=>Math.floor(Date.now()/1000);
(async()=>{
  const K=load("secrets/devnet-keeper.json"), T=load("secrets/devnet-tester.json");
  const ck=cl(K), ct=cl(T); const H=await import("../pmhelpers.mjs");
  const s0=await conn.getBalance(K.publicKey);
  const r=await ck.send.createBetVault({name:"Flinch BTC 0.300% 6m L60",commitDurationSecs:60,marketDurationSecs:330,minTotal:2,lpBps:10000,voidGraceSecs:300});
  const bv=new PublicKey(r.vaultPda||r.betVaultPda||Object.values(r).find(v=>typeof v==="string"&&v.length>40));
  console.log("bet vault",bv.toBase58(),JSON.stringify(r).slice(0,200),"rent SOL",(s0-await conn.getBalance(K.publicKey))/1e9);
  const t0=await usdc(T.publicKey);
  console.log("tester bets 10 YES",await ct.send.betCommit(bv,"yes",10));
  console.log("keeper bets 6 NO",await ck.send.betCommit(bv,"no",6));
  let v=await ck.fetchBetVault(bv);
  console.log("totals yes",v.yesTotal.toString(),"no",v.noTotal.toString(),"commitEnd-now",v.commitEndTs.toNumber()-nowS(),"marketEnd-commitEnd",v.marketEndTs.toNumber()-v.commitEndTs.toNumber());
  await sleep((v.commitEndTs.toNumber()-nowS()+2)*1000);
  const s1=await conn.getBalance(K.publicKey);
  const L=await ck.send.launchBetVault(bv);
  const market=new PublicKey(L.marketPda);
  console.log("launched",L.marketPda,"launch rent SOL",(s1-await conn.getBalance(K.publicKey))/1e9);
  let m=await ck.fetchMarket(market); v=await ck.fetchBetVault(bv);
  console.log("market authority=vault?",m.authority.equals(bv),"name",decodeName(m.name),"start",m.startTs.toNumber(),"end-start",m.endTs.toNumber()-m.startTs.toNumber());
  console.log("launch price yes",H.marketState(m).price.toFixed(4),"price_bps",v.priceBps,"effective_lp_bps",v.effectiveLpBps);
  const q=H.quoteSwap(m,"usdcToNo",3e6);
  console.log("tester trades: buy 3 NO",await ct.send.swap(market,"usdcToNo",3e6,H.minOutput(q,300)));
  m=await ck.fetchMarket(market); console.log("price after",H.marketState(m).price.toFixed(4));
  await sleep((m.endTs.toNumber()-nowS()+3)*1000);
  console.log("resolve NO",await ck.send.resolveBetVault(bv,"no"));
  console.log("settle",await ck.send.settleBetVault(bv));
  v=await ck.fetchBetVault(bv); console.log("payout pool",v.payoutPool.toString(),"winning side",v.winningSide);
  try{console.log("tester claimBet (loser)",await ct.send.claimBet(bv))}catch(e){console.log("tester claimBet:",(e.message||"").slice(0,90))}
  try{console.log("tester claimWinnings (NO tokens bought)",await ct.send.claimWinnings(market))}catch(e){console.log("tester claimWinnings:",(e.message||"").slice(0,90))}
  const kb=await usdc(K.publicKey);
  try{console.log("keeper claimBet (winner)",await ck.send.claimBet(bv))}catch(e){console.log("keeper claimBet:",(e.message||"").slice(0,90))}
  console.log("keeper got from claimBet",((await usdc(K.publicKey))-kb).toFixed(4));
  console.log("tester net",((await usdc(T.publicKey))-t0).toFixed(4),"(bet 10 YES lost, traded 3 NO won)");
})().catch(e=>{console.error("ERR",e.message||e);if(e.logs)console.error(e.logs.slice(-6));process.exit(1)});
