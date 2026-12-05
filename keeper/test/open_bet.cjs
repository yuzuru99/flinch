// Opens a Flinch bet the way the app does (vault + stake + 1% fee + 0.03 SOL deposit, resolver = Flinch).
//   node test/open_bet.cjs [ASSET] [thrPct] [minutes] [startsInSecs] [side yes|no] [amount] [opponent]
const fs=require("fs"),path=require("path");process.chdir(path.join(__dirname,".."));
const {Connection,Keypair,PublicKey,SystemProgram,Transaction,ComputeBudgetProgram,sendAndConfirmTransaction}=require("@solana/web3.js");
const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient,randomU48,deriveBetVaultPda}=require("@pm-amm/sdk");
const spl=require("@solana/spl-token");
const PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),USDC=new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"),RESOLVER=new PublicKey("FrV3QZYeCZMLCrBLRAH5y9JM2fy29jx5VZ9nX8a3ZtX5");
const conn=new Connection(process.env.RPC_URL||"https://api.devnet.solana.com","confirmed");
const [asset="BTC",thr="0.700",minutes="5",starts="600",side="yes",amount="2",opp]=process.argv.slice(2);
(async()=>{
  const A=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.KEYPAIR||"secrets/devnet-tester.json"))));
  const c=PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(A),{commitment:"confirmed"}),PROGRAM_ID,USDC);
  const id=randomU48(),pda=deriveBetVaultPda(PROGRAM_ID,id),raw=Math.floor(Number(amount)*1e6);
  const ata=o=>spl.getAssociatedTokenAddressSync(USDC,o,true);
  const tx=new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({units:400000}),
    await c.ix.initializeBetVault({authority:A.publicKey,vaultId:id,name:`Flinch ${asset} ${Number(thr).toFixed(3)}% ${minutes}m`,commitDurationSecs:Number(starts),marketDurationSecs:Number(minutes)*60+60,minTotal:1_000_000,lpBps:0,resolver:RESOLVER,voidGraceSecs:3600,allowlist:opp?[A.publicKey,new PublicKey(opp)]:[]}),
    await c.ix.betCommit({signer:A.publicKey,betVault:pda,side,amount:raw}),
    spl.createAssociatedTokenAccountIdempotentInstruction(A.publicKey,ata(RESOLVER),RESOLVER,USDC),
    spl.createTransferCheckedInstruction(ata(A.publicKey),USDC,ata(RESOLVER),A.publicKey,Math.ceil(raw/100),6),
    SystemProgram.transfer({fromPubkey:A.publicKey,toPubkey:RESOLVER,lamports:30_000_000}));
  console.log(pda.toBase58(),await sendAndConfirmTransaction(conn,tx,[A]));
})().catch(e=>{console.error("ERR",String(e.message).slice(0,300));process.exit(1)});
