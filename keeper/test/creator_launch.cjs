// The creator launches their own bet before Flinch does: Flinch must send the 0.03 SOL deposit back
// ("creator launched it") and still resolve and settle the bet.
const fs=require("fs"),path=require("path");process.chdir(path.join(__dirname,".."));
const {Connection,Keypair,PublicKey,SystemProgram,Transaction,ComputeBudgetProgram,sendAndConfirmTransaction}=require("@solana/web3.js");
const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient,randomU48,deriveBetVaultPda}=require("@pm-amm/sdk");
const PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),USDC=new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"),RESOLVER=new PublicKey("FrV3QZYeCZMLCrBLRAH5y9JM2fy29jx5VZ9nX8a3ZtX5");
const conn=new Connection("https://api.devnet.solana.com","confirmed");
const load=f=>Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("secrets/"+f))));
const cl=kp=>PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(kp),{commitment:"confirmed"}),PROGRAM_ID,USDC);
const sleep=ms=>new Promise(r=>setTimeout(r,ms)),now=()=>Date.now()/1000;
(async()=>{
  const A=load("devnet-tester.json"),B=load("devnet-player2.json"),ca=cl(A);
  const id=randomU48(),pda=deriveBetVaultPda(PROGRAM_ID,id);
  const tx=new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({units:400000}),
    await ca.ix.initializeBetVault({authority:A.publicKey,vaultId:id,name:"Flinch SOL 0.300% 5m",commitDurationSecs:60,marketDurationSecs:360,minTotal:1_000_000,lpBps:0,resolver:RESOLVER,voidGraceSecs:3600,allowlist:[]}),
    await ca.ix.betCommit({signer:A.publicKey,betVault:pda,side:"yes",amount:1_000_000}),
    SystemProgram.transfer({fromPubkey:A.publicKey,toPubkey:RESOLVER,lamports:30_000_000}));
  console.log("created",pda.toBase58(),await sendAndConfirmTransaction(conn,tx,[A]));
  await cl(B).send.betCommit(pda,"no",1);
  const v=await ca.fetchBetVault(pda);const t=v.commitEndTs.toNumber();
  await sleep(Math.max(0,(t-now()+0.3)*1000));
  for(let i=0;i<10;i++){try{const r=await ca.send.launchBetVault(pda);console.log("creator launched",r.signature,"at +"+(now()-t).toFixed(1)+"s");break}catch(e){if(/AlreadyLaunched|already/i.test(String(e.message))){console.log("Flinch launched first");break}await sleep(400)}}
  const sol0=await conn.getBalance(A.publicKey);
  for(let i=0;i<60;i++){await sleep(10000);const sigs=await conn.getSignaturesForAddress(pda,{limit:20});const m=sigs.map(s=>s.memo||"").join(" ");
    if(/deposit-refund/.test(m)&&/flinch:v4/.test(m)){console.log("deposit refund memo + v4 resolve memo found");break}}
  const x=await ca.fetchBetVault(pda);console.log("settled",x.settled,"winner",x.winningSide,"SOL back",((await conn.getBalance(A.publicKey))-sol0)/1e9);
})().catch(e=>{console.error("ERR",String(e.message).slice(0,300));process.exit(1)});
