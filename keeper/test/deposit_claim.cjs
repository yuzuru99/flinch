// Attack check: one transaction creates two Flinch vaults next to a single 0.03 SOL deposit. The
// resolver must not treat that transfer as the deposit of either vault (so it can't be refunded twice).
const fs=require("fs"),path=require("path");process.chdir(path.join(__dirname,".."));
const {Connection,Keypair,PublicKey,SystemProgram,Transaction,ComputeBudgetProgram,sendAndConfirmTransaction}=require("@solana/web3.js");
const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient,randomU48,deriveBetVaultPda}=require("@pm-amm/sdk");
const PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),USDC=new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"),RESOLVER=new PublicKey("FrV3QZYeCZMLCrBLRAH5y9JM2fy29jx5VZ9nX8a3ZtX5");
const conn=new Connection("https://api.devnet.solana.com","confirmed");
(async()=>{
  const A=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("secrets/devnet-tester.json"))));
  const c=PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(A),{commitment:"confirmed"}),PROGRAM_ID,USDC);
  const tx=new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({units:600000}));const pdas=[];
  for(let i=0;i<2;i++){const id=randomU48();pdas.push(deriveBetVaultPda(PROGRAM_ID,id));
    tx.add(await c.ix.initializeBetVault({authority:A.publicKey,vaultId:id,name:"Flinch BTC 0.500% 5m",commitDurationSecs:60,marketDurationSecs:360,minTotal:1_000_000,lpBps:0,resolver:RESOLVER,voidGraceSecs:3600,allowlist:[]}));}
  tx.add(SystemProgram.transfer({fromPubkey:A.publicKey,toPubkey:RESOLVER,lamports:30_000_000}));
  console.log(pdas.map(p=>p.toBase58()).join(" "),await sendAndConfirmTransaction(conn,tx,[A]));
})().catch(e=>{console.error("ERR",String(e.message).slice(0,300));process.exit(1)});
