// Probe pm-AMM commitment vaults on devnet: create (commit 60 s, market 300 s), commit from two wallets on
// opposite sides, launch, read the market (authority, price, reserves), trade, resolve, claim.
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
(async()=>{
  const K=load("secrets/devnet-keeper.json"), T=load("secrets/devnet-tester.json");
  const ck=cl(K), ct=cl(T); const H=await import("../pmhelpers.mjs");
  const sol0=await conn.getBalance(K.publicKey);
  const {vaultId,vaultPda,signature}=await ck.send.createVault({name:"Flinch probe vault",commitDurationSecs:60,marketDurationSecs:420,minTotalUsdc:20});
  const vault=new PublicKey(vaultPda);
  console.log("vault",vaultPda,"id",vaultId,"rent so far SOL",(sol0-await conn.getBalance(K.publicKey))/1e9);
  const u0={k:await usdc(K.publicKey),t:await usdc(T.publicKey)};
  console.log("commit tester 30 yes", await ct.send.vaultCommit(vault,"yes",30));
  console.log("commit keeper 10 no", await ck.send.vaultCommit(vault,"no",10));
  let v=await ck.fetchVault(vault);
  console.log("vault totals yes",v.yesTotal.toString(),"no",v.noTotal.toString(),"commitEnd",v.commitEndTs.toString(),"marketEnd",v.marketEndTs.toString(),"now",Math.floor(Date.now()/1000));
  await sleep((v.commitEndTs.toNumber()-Math.floor(Date.now()/1000)+3)*1000);
  const sol1=await conn.getBalance(K.publicKey);
  const {marketPda}=await ck.send.launchVaultMarket(vault);
  const market=new PublicKey(marketPda);
  console.log("launched",marketPda,"launch rent SOL",(sol1-await conn.getBalance(K.publicKey))/1e9);
  let m=await ck.fetchMarket(market);
  console.log("market authority",m.authority.toBase58(),"keeper?",m.authority.equals(K.publicKey),"vault?",m.authority.equals(vault),"name",decodeName(m.name),"start",m.startTs.toString(),"end",m.endTs.toString());
  console.log("price yes",H.marketState(m).price.toFixed(4));
  v=await ck.fetchVault(vault); console.log("vault after launch winningPriceBps",v.winningPriceBps,"launched",v.launched);
  console.log("claimCommitter tester", await ct.send.claimCommitter(vault,market));
  console.log("claimCommitter keeper", await ck.send.claimCommitter(vault,market));
  const lpT=await ct.fetchLpPosition(market,T.publicKey), lpK=await ck.fetchLpPosition(market,K.publicKey);
  console.log("lp shares tester",lpT&&lpT.shares.toString(),"keeper",lpK&&lpK.shares.toString());
  // a third party trade: tester buys 5 NO (acts as trader too)
  m=await ct.fetchMarket(market); const q=H.quoteSwap(m,"usdcToNo",5e6);
  console.log("trade buy 5 NO",await ct.send.swap(market,"usdcToNo",5e6,H.minOutput(q,300)));
  m=await ct.fetchMarket(market); console.log("price yes after",H.marketState(m).price.toFixed(4));
  // try resolve early (should fail), then wait to end and resolve as keeper
  try{await ck.send.resolveMarket(market,"no");console.log("EARLY RESOLVE WORKED?!")}catch(e){console.log("early resolve rejected:",(e.message||"").slice(0,80))}
  const wait=m.endTs.toNumber()-Math.floor(Date.now()/1000)+3; console.log("wait",wait); await sleep(wait*1000);
  try{console.log("resolve by keeper",await ck.send.resolveMarket(market,"no"))}catch(e){console.log("keeper resolve failed:",(e.message||"").slice(0,200)); if(e.logs)console.log(e.logs.slice(-4))}
  for(const [n,c,kp] of [["tester",ct,T],["keeper",ck,K]]){
    try{await c.send.claimLpResiduals(market)}catch(e){console.log(n,"residuals:",(e.message||"").slice(0,60))}
    try{await c.send.claimWinnings(market)}catch(e){console.log(n,"winnings:",(e.message||"").slice(0,60))}
    const lp=await c.fetchLpPosition(market,kp.publicKey);
    if(lp&&lp.shares&&!lp.shares.isZero()){try{await c.send.withdrawLiquidity(market,lp.shares);console.log(n,"withdrew LP")}catch(e){console.log(n,"withdraw:",(e.message||"").slice(0,80))}}
  }
  console.log("USDC change tester",((await usdc(T.publicKey))-u0.t).toFixed(4),"keeper",((await usdc(K.publicKey))-u0.k).toFixed(4));
  console.log("SOL spent by keeper",(sol0-await conn.getBalance(K.publicKey))/1e9);
})().catch(e=>{console.error("ERR",e.message||e);if(e.logs)console.error(e.logs.slice(-6));process.exit(1)});
