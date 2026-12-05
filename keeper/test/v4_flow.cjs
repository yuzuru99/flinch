// End-to-end for resolver v4 on devnet. Resolver = RESOLVER key (run resolver.cjs with it separately).
// A player creates two bets the way the app does, in ONE transaction each: init vault + own stake + 0.03 SOL
// launch deposit to the resolver. Vault A gets a stake on the other side and should launch, resolve, settle;
// vault B stays one-sided and should NOT launch, its deposit should come back, and the stake refunds.
const fs=require("fs");process.chdir(require("path").join(__dirname,".."));
const {Connection,Keypair,PublicKey,SystemProgram,ComputeBudgetProgram,LAMPORTS_PER_SOL}=require("@solana/web3.js");
const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient,deriveBetVaultPda,randomU48}=require("@pm-amm/sdk");
const {getAssociatedTokenAddressSync}=require("@solana/spl-token");
const PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"), USDC=new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const conn=new Connection("https://api.devnet.solana.com","confirmed");
const load=f=>Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f))));
const sleep=ms=>new Promise(r=>setTimeout(r,ms)), nowS=()=>Math.floor(Date.now()/1000);
const R=async(fn)=>{for(let i=0;;i++){try{return await fn()}catch(e){if(i>8||!String(e.message||e).includes("429"))throw e;await sleep(2000*(i+1))}}};
const usdc=async pk=>Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC,pk))).value.amount)/1e6;
(async()=>{
  const P=load(process.env.PLAYER||"secrets/devnet-keeper.json"), RES=new PublicKey(process.env.RESOLVER);
  const c=PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(P),{commitment:"confirmed"}),PROGRAM_ID,USDC);
  const create=async(name,side,amount)=>{
    const vaultId=randomU48(), pda=deriveBetVaultPda(PROGRAM_ID,vaultId);
    const ixs=[ComputeBudgetProgram.setComputeUnitLimit({units:400000}),
      await c.ix.initializeBetVault({authority:P.publicKey,vaultId,name,commitDurationSecs:60,marketDurationSecs:5*60+30,minTotal:1e6,lpBps:0,resolver:RES,voidGraceSecs:600}),
      await c.ix.betCommit({signer:P.publicKey,betVault:pda,side,amount:amount*1e6}),
      SystemProgram.transfer({fromPubkey:P.publicKey,toPubkey:RES,lamports:0.03*LAMPORTS_PER_SOL})];
    const sig=await c.sendIxs(ixs); return {pda,sig};
  };
  const sol0=await conn.getBalance(P.publicKey);
  const A=await create("Flinch BTC 0.050% 5m","yes",2); console.log("A created",A.pda.toBase58(),A.sig);
  console.log("A other side",await c.send.betCommit(A.pda,"no",3));
  const B=await create("Flinch BTC 0.050% 5m","yes",2); console.log("B created (one-sided)",B.pda.toBase58(),B.sig);
  // B: wait until the resolver gave the deposit back, then refund the stake
  for(let i=0;i<60;i++){const s=await R(()=>conn.getSignaturesForAddress(P.publicKey,{limit:15}));const hit=s.find(x=>x.memo&&x.memo.includes("flinch:deposit-refund|"+B.pda.toBase58()));if(hit){console.log("B deposit back:",hit.memo,hit.signature);break}await sleep(5000)}
  const u0=await usdc(P.publicKey); console.log("B refund stake",await c.send.refundBet(B.pda)); console.log("B stake back",((await usdc(P.publicKey))-u0).toFixed(4));
  // A: wait for settlement, then claim
  for(let i=0;i<120;i++){const v=await R(()=>c.fetchBetVault(A.pda));if(v.settled){console.log("A settled, winner",v.winningSide===1?"FLINCH":"FREEZE","payout pool",v.payoutPool.toNumber()/1e6);break}await sleep(10000)}
  const u1=await usdc(P.publicKey); console.log("A claim",await c.send.claimBet(A.pda)); console.log("A claimed",((await usdc(P.publicKey))-u1).toFixed(4),"(player held both sides: 5)");
  console.log("player SOL spent overall",((sol0-await conn.getBalance(P.publicKey))/1e9).toFixed(5),"(two vault rents + positions, one deposit kept for A's launch)");
})().catch(e=>{console.error("ERR",String(e.message||e).slice(0,300));if(e.logs)console.error(e.logs.slice(-5));process.exit(1)});
