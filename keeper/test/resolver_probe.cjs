// Probe the facts the v2 design rests on: a creator (tester) opens a bet vault whose resolver is ANOTHER key
// (keeper); the resolver launches and resolves it. Also: lp_bps = 0, a ">" name, a one-day staking window.
const fs=require("fs");process.chdir(require("path").join(__dirname,".."));
const {Connection,Keypair,PublicKey}=require("@solana/web3.js");
const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient,decodeName}=require("@pm-amm/sdk");
const PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"), USDC=new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const conn=new Connection("https://api.devnet.solana.com","confirmed");
const load=f=>Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f))));
const sleep=ms=>new Promise(r=>setTimeout(r,ms)), nowS=()=>Math.floor(Date.now()/1000);
const cl=kp=>PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(kp),{commitment:"confirmed"}),PROGRAM_ID,USDC);
const R=async(fn)=>{for(let i=0;;i++){try{return await fn()}catch(e){if(i>6||!String(e.message||e).includes("429"))throw e;await sleep(2000*(i+1))}}};
const short=e=>String(e.message||e).replace(/\s+/g," ").slice(0,160);
(async()=>{
  const C=load("secrets/devnet-tester.json"), Rz=load("secrets/devnet-keeper.json");
  const cc=cl(C), cr=cl(Rz);
  // 0) refund on a vault that can never launch (left over from the first run, if given)
  if(process.env.DEAD){const d=new PublicKey(process.env.DEAD);for(const [n,c] of [["creator",cc],["resolver",cr]]){try{console.log("R) refund",n,await c.send.refundBet(d))}catch(e){console.log("R) refund",n,"FAILED:",short(e))}}}
  // 2) the vault we run end to end: resolver = keeper key, creator = tester
  let r;
  try{r=await cc.send.createBetVault({name:"Flinch BTC 0.150% 6m L60",commitDurationSecs:60,marketDurationSecs:330,minTotal:2,lpBps:0,voidGraceSecs:600,resolver:Rz.publicKey});console.log("B) lp_bps 0 + resolver=other: OK",r.betVaultPda)}
  catch(e){console.log("B) lp_bps 0 FAILED:",short(e));r=await cc.send.createBetVault({name:"Flinch BTC 0.150% 6m L60",commitDurationSecs:60,marketDurationSecs:300,minTotal:2,lpBps:5000,marketDurationSecs:330,voidGraceSecs:600,resolver:Rz.publicKey});console.log("B') lp_bps 5000 + resolver=other: OK",r.betVaultPda)}
  const bv=new PublicKey(r.betVaultPda);
  let v=await R(()=>cc.fetchBetVault(bv)); console.log("vault authority=tester",v.authority.equals(C.publicKey),"resolver=keeper",v.resolver.equals(Rz.publicKey),"lp_bps",v.lpBps);
  await cc.send.betCommit(bv,"yes",2); await cr.send.betCommit(bv,"no",3); console.log("staked 2 / 3");
  await sleep((v.commitEndTs.toNumber()-nowS()+2)*1000);
  const s0=await conn.getBalance(Rz.publicKey);
  try{const L=await cr.send.launchBetVault(bv);console.log("C) resolver launches: OK, rent paid by resolver SOL",((s0-await conn.getBalance(Rz.publicKey))/1e9).toFixed(5),"market",L.marketPda)}catch(e){console.log("C) resolver launch FAILED:",short(e));return}
  v=await R(()=>cc.fetchBetVault(bv)); const m=await R(()=>cc.fetchMarket(v.market));
  console.log("market authority = vault",m.authority.equals(bv),"name",decodeName(m.name),"effective lp_bps",v.effectiveLpBps,"liquidity L0",m.lZero.toString());
  try{await cc.send.resolveBetVault(bv,"no");console.log("D) CREATOR could resolve?!")}catch(e){console.log("D) creator (not resolver) cannot resolve:",short(e).slice(0,70))}
  await sleep((m.endTs.toNumber()-nowS()+3)*1000);
  try{await cc.send.resolveBetVault(bv,"yes");console.log("E) creator resolve after end?! (should fail)")}catch(e){console.log("E) creator still cannot resolve:",short(e).slice(0,70))}
  console.log("F) resolver resolves:",await cr.send.resolveBetVault(bv,"no"));
  console.log("G) anyone settles:",await cc.send.settleBetVault(bv));
  v=await R(()=>cc.fetchBetVault(bv)); console.log("payout pool",v.payoutPool.toNumber()/1e6,"(pot 5)");
  try{await cc.send.claimBet(bv);console.log("loser claim closes position")}catch(e){console.log("loser claim:",short(e).slice(0,80))}
  console.log("winner claim",await cr.send.claimBet(bv));
})().catch(e=>{console.error("ERR",short(e));if(e.logs)console.error(e.logs.slice(-5));process.exit(1)});
