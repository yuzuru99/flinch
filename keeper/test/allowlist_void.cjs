// (1) allowlist: a 1v1 vault that only the creator may join rejects anyone else.
// (2) void: a launched vault nobody resolves can be voided after end + grace, and every stake comes back.
const fs=require("fs");process.chdir(require("path").join(__dirname,".."));
const {Connection,Keypair,PublicKey}=require("@solana/web3.js");
const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient}=require("@pm-amm/sdk");
const {getAssociatedTokenAddressSync}=require("@solana/spl-token");
const PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"), USDC=new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const conn=new Connection("https://api.devnet.solana.com","confirmed");
const load=f=>Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f))));
const sleep=ms=>new Promise(r=>setTimeout(r,ms)), nowS=()=>Math.floor(Date.now()/1000);
const cl=kp=>PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(kp),{commitment:"confirmed"}),PROGRAM_ID,USDC);
const R=async(fn)=>{for(let i=0;;i++){try{return await fn()}catch(e){if(i>6||!String(e.message||e).includes("429"))throw e;await sleep(2000*(i+1))}}};
const short=e=>String(e.message||e).replace(/\s+/g," ").slice(0,140);
const usdc=async pk=>Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC,pk))).value.amount)/1e6;
(async()=>{
  const A=load("secrets/devnet-tester.json"), B=load("secrets/devnet-keeper.json"); const ca=cl(A), cb=cl(B);
  const a=await ca.send.createBetVault({name:"Flinch BTC 0.150% 6m L60",commitDurationSecs:120,marketDurationSecs:330,minTotal:2,lpBps:0,voidGraceSecs:600,allowlist:[A.publicKey]});
  try{await cb.send.betCommit(new PublicKey(a.betVaultPda),"no",1);console.log("1) ALLOWLIST NOT ENFORCED?!")}catch(e){console.log("1) outsider rejected:",/NotOnAllowlist|0x17|custom program error/.test(short(e))?"OK":short(e))}
  // void path: resolver = B, nobody resolves
  const v=await ca.send.createBetVault({name:"Flinch BTC 0.150% 6m L60",commitDurationSecs:60,marketDurationSecs:330,minTotal:2,lpBps:0,voidGraceSecs:300,resolver:B.publicKey});
  const bv=new PublicKey(v.betVaultPda);
  const a0=await usdc(A.publicKey), b0=await usdc(B.publicKey);
  await ca.send.betCommit(bv,"yes",2); await cb.send.betCommit(bv,"no",3);
  let x=await R(()=>ca.fetchBetVault(bv)); await sleep((x.commitEndTs.toNumber()-nowS()+2)*1000);
  const L=await ca.send.launchBetVault(bv); console.log("2) creator launches own vault: OK");
  const m=await R(()=>ca.fetchMarket(new PublicKey(L.marketPda)));
  try{await ca.send.voidBetVault(bv);console.log("2) EARLY VOID WORKED?!")}catch(e){console.log("2) early void rejected: OK")}
  await sleep((m.endTs.toNumber()+300-nowS()+5)*1000);
  console.log("2) void after end+grace:",await ca.send.voidBetVault(bv));
  await ca.send.claimBet(bv); await cb.send.claimBet(bv);
  console.log("2) refunds: A",((await usdc(A.publicKey))-a0).toFixed(4),"B",((await usdc(B.publicKey))-b0).toFixed(4),"(0 = whole stake back)");
})().catch(e=>{console.error("ERR",short(e));if(e.logs)console.error(e.logs.slice(-5));process.exit(1)});
